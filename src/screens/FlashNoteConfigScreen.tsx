import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useState } from 'react';
import { View, StyleSheet, ScrollView, Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import { pageCardStyles } from '../components/pageCardStyles';
import { isSafeWebDavPath } from '../utils/webDavPaths';
import { normalizePath } from '../utils/pathUtils';
import { useSettingsStore } from '../store/useSettingsStore';
import { flashNoteService } from '../services/FlashNoteService';
import { needsFlashSwitch } from '../services/flashNoteLocation';
import { FlashSwitchSheet, flashSwitchErrorKey } from '../components/settings/FlashSwitchSheet';
import { SettingsEditSheet } from '../components/settings/SettingsEditSheet';
import { WebDavFolderEditor } from '../components/settings/WebDavFolderEditor';
import {
    SettingsChoice,
    SettingsFieldInput,
    SettingsGroup,
    SettingsGroupLabel,
    SettingsPrimaryButton,
    SettingsRow,
    SettingsSheet,
    SettingsToast,
    useSettingsToast,
} from '../components/settings';

const SUFFIX_REFERENCE = '\n>';
const SUFFIX_EMOJI = '\n👉';

type PathField = 'mainPath' | 'historyFolder';
type Editor = PathField | 'webDavFolder' | 'suffix';

export const FlashNoteConfigScreen = () => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const flashNoteConfig = useSettingsStore(state => state.flashNoteConfig);
    const setFlashNoteConfig = useSettingsStore(state => state.setFlashNoteConfig);
    const { toast, showToast } = useSettingsToast();
    const flashNoteFolder = useSettingsStore(state => state.webDavConfig.flashNoteFolder);
    const [activeEditor, setActiveEditor] = useState<Editor | null>(null);
    const [pathDraft, setPathDraft] = useState('');
    const [customSuffix, setCustomSuffix] = useState('');
    const [warning, setWarning] = useState(false);
    const [switchError, setSwitchError] = useState('');
    const [saving, setSaving] = useState(false);

    const fullPathValue = flashNoteConfig.path
        ? `${flashNoteConfig.path}/${flashNoteConfig.filename}`
        : flashNoteConfig.filename;
    const historyFolderValue = flashNoteConfig.historyFolderPath ?? '';
    const mainPathLabel = t('settings.flashNoteLocation', '存储位置');
    const historyFolderLabel = t('settings.historyFolderPath');
    const editingMainPath = activeEditor === 'mainPath';
    const pathEditorLabel = editingMainPath ? mainPathLabel : historyFolderLabel;

    const closeEditor = () => setActiveEditor(null);

    const openPathEditor = (field: PathField) => {
        setPathDraft(field === 'mainPath' ? fullPathValue : historyFolderValue);
        setActiveEditor(field);
    };

    const suffixDisplay = (() => {
        if (!flashNoteConfig.suffix) return t('settings.suffixPresets.none');
        if (flashNoteConfig.suffix === SUFFIX_REFERENCE) return t('flashNoteConfigScreen.referenceShort', '换行引用');
        if (flashNoteConfig.suffix === SUFFIX_EMOJI) return t('flashNoteConfigScreen.emojiShort', '换行表情');
        return flashNoteConfig.suffix.replace(/\n/g, '↵');
    })();

    const openSuffixEditor = () => {
        setCustomSuffix(
            flashNoteConfig.suffix === SUFFIX_REFERENCE || flashNoteConfig.suffix === SUFFIX_EMOJI
                ? ''
                : flashNoteConfig.suffix
        );
        setActiveEditor('suffix');
    };

    const savePath = async () => {
        if (saving) return;
        const normalized = normalizePath(pathDraft.trim());
        if (editingMainPath && !normalized) {
            Alert.alert(t('settings.failure'), t('settings.error.notEmpty'));
            return;
        }

        if (!isSafeWebDavPath(normalized)) {
            Alert.alert(t('settings.failure'), t('settings.error.validation'));
            return;
        }
        const slash = normalized.lastIndexOf('/');
        const change = editingMainPath
            ? { path: normalized.substring(0, slash), filename: normalized.slice(slash + 1) }
            : { historyFolderPath: normalized };
        if (!warning && needsFlashSwitch(change)) {
            setWarning(true);
            return;
        }
        setSaving(true);
        try {
            await flashNoteService.changeLocation(change);
            setWarning(false);
            setSwitchError('');
            closeEditor();
            showToast(editingMainPath
                ? t('flashNoteConfigScreen.mainSavedToast', '已保存，主文件已同步')
                : t('flashNoteConfigScreen.historySavedToast', '已保存，历史归档已扫描'));
        } catch (error) {
            if (warning && needsFlashSwitch(change)) {
                setSwitchError(t(flashSwitchErrorKey(error)));
                return;
            }
            setWarning(false);
            console.error('Failed to save and sync flash note path:', error);
            Alert.alert(t('settings.failure'), editingMainPath
                ? t('flashNoteConfigScreen.saveSyncFailed')
                : t('flashNoteConfigScreen.saveSuccessHistorySyncFailed'));
        } finally {
            setSaving(false);
        }
    };

    const handleSelectPresetSuffix = (suffix: string) => {
        setFlashNoteConfig({ suffix });
        showToast(t('flashNoteConfigScreen.suffixSavedToast', '结尾后缀已保存'));
    };

    const handleApplyCustomSuffix = () => {
        setFlashNoteConfig({ suffix: customSuffix });
        showToast(t('flashNoteConfigScreen.suffixSavedToast', '结尾后缀已保存'));
    };

    return (
        <View style={styles.container}>
            <ScrollView contentContainerStyle={styles.content}>
                <View style={styles.section}>
                    <SettingsGroupLabel plain>{t('flashNoteConfigScreen.storageGroup', '存储')}</SettingsGroupLabel>
                    <SettingsGroup>
                        <SettingsRow
                            icon="file-document-outline"
                            title={mainPathLabel}
                            value={fullPathValue}
                            onPress={() => openPathEditor('mainPath')}
                        />
                        <SettingsRow
                            icon="folder-outline"
                            title={historyFolderLabel}
                            value={historyFolderValue}
                            onPress={() => openPathEditor('historyFolder')}
                        />
                        <SettingsRow
                            icon="cloud-outline"
                            title={t('settings.cloudProvider.webdav.flashNoteFolder')}
                            value={flashNoteFolder}
                            onPress={() => setActiveEditor('webDavFolder')}
                            last
                        />
                    </SettingsGroup>
                </View>

                <View style={styles.section}>
                    <SettingsGroupLabel plain>{t('flashNoteConfigScreen.formatGroup', '格式')}</SettingsGroupLabel>
                    <SettingsGroup>
                        <SettingsRow
                            icon="format-quote-close"
                            title={t('settings.flashNoteSuffixRow', '结尾后缀')}
                            value={suffixDisplay}
                            onPress={openSuffixEditor}
                            last
                        />
                    </SettingsGroup>
                </View>
            </ScrollView>

            {warning && <FlashSwitchSheet busy={saving} error={switchError} onConfirm={savePath}
                onClose={() => { setWarning(false); setSwitchError(''); }} />}
            {!warning && (editingMainPath || activeEditor === 'historyFolder') && (
                <SettingsEditSheet
                    title={pathEditorLabel}
                    confirmLabel={t('common.save')}
                    onClose={closeEditor}
                    onConfirm={savePath}
                    busy={saving}
                >
                    <SettingsFieldInput
                        label={pathEditorLabel}
                        value={pathDraft}
                        onChangeText={setPathDraft}
                        placeholder={editingMainPath ? 'notes/flash_notes.md' : 'archive/flash_notes'}
                        editable={!saving}
                        autoFocus
                    />
                </SettingsEditSheet>
            )}

            <SettingsSheet
                visible={activeEditor === 'suffix'}
                title={t('settings.flashNoteSuffixRow', '结尾后缀')}
                onClose={closeEditor}
            >
                <View style={styles.choices}>
                    <SettingsChoice
                        title={t('settings.suffixPresets.none')}
                        selected={!flashNoteConfig.suffix}
                        onPress={() => handleSelectPresetSuffix('')}
                    />
                    <SettingsChoice
                        title={`\n> ${t('flashNoteConfigScreen.reference')}`}
                        selected={flashNoteConfig.suffix === SUFFIX_REFERENCE}
                        onPress={() => handleSelectPresetSuffix(SUFFIX_REFERENCE)}
                    />
                    <SettingsChoice
                        title={`\n👉 ${t('flashNoteConfigScreen.emojiSuffix', '(表情)')}`}
                        selected={flashNoteConfig.suffix === SUFFIX_EMOJI}
                        onPress={() => handleSelectPresetSuffix(SUFFIX_EMOJI)}
                    />
                </View>
                <SettingsFieldInput
                    label={t('settings.customSuffix')}
                    value={customSuffix}
                    onChangeText={setCustomSuffix}
                    placeholder="\n> "
                />
                <SettingsPrimaryButton
                    label={t('flashNoteConfigScreen.applyCustomSuffix', '应用自定义后缀')}
                    onPress={handleApplyCustomSuffix}
                />
            </SettingsSheet>

            {activeEditor === 'webDavFolder' && <WebDavFolderEditor field="flashNoteFolder" onClose={closeEditor} />}
            <SettingsToast message={toast} />
        </View>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: colors.background,
    },
    content: { ...pageCardStyles(colors).pageInset, paddingVertical: 20, gap: 20 },
    section: { gap: 8 },
    choices: {
        paddingHorizontal: 12,
        paddingBottom: 8,
    },
}));
