import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useState, useEffect, useRef, type ComponentRef } from 'react';
import {
    Modal,
    View,
    Text,
    TextInput,
    TouchableOpacity,
    StyleSheet,
    KeyboardAvoidingView,
    Platform,
} from 'react-native';
import { textInputColors, theme } from '../utils/theme';
import { useTranslation } from 'react-i18next';
import { useSettingsFont } from './settings';

interface RenameDialogProps {
    visible: boolean;
    currentName: string;
    onConfirm: (newName: string) => void;
    onCancel: () => void;
}

export const RenameDialog: React.FC<RenameDialogProps> = ({
    visible,
    currentName,
    onConfirm,
    onCancel,
}) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const font = useSettingsFont();
    const [newName, setNewName] = useState(currentName);
    const inputRef = useRef<ComponentRef<typeof TextInput>>(null);

    useEffect(() => {
        if (visible) {
            setNewName(currentName);
            // 自动聚焦并选中文件名（不含扩展名）
            setTimeout(() => {
                inputRef.current?.focus();
            }, 100);
        }
    }, [visible, currentName]);

    const handleConfirm = () => {
        const trimmedName = newName.trim();
        if (trimmedName && trimmedName !== currentName) {
            onConfirm(trimmedName);
        }
        onCancel();
    };

    return (
        <Modal
            animationType="fade"
            transparent={true}
            visible={visible}
            onRequestClose={onCancel}
        >
            <KeyboardAvoidingView
                behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                style={styles.overlay}
            >
                <View style={styles.container}>
                    <Text style={[styles.title, { fontSize: font.chatHeading2 }]}>{t('common.rename')}</Text>

                    <TextInput
                        {...textInputColors}
                        ref={inputRef}
                        style={[styles.input, { fontSize: font.chatBody }]}
                        value={newName}
                        onChangeText={setNewName}
                        placeholder={t('common.enterNewName')}
                        autoFocus
                        selectTextOnFocus
                        onSubmitEditing={handleConfirm}
                    />

                    <View style={styles.buttonContainer}>
                        <TouchableOpacity
                            style={[styles.button, styles.cancelButton]}
                            onPress={onCancel}
                        >
                            <Text style={[styles.cancelButtonText, { fontSize: font.chatBody }]}>{t('common.cancel')}</Text>
                        </TouchableOpacity>

                        <TouchableOpacity
                            style={[styles.button, styles.confirmButton]}
                            onPress={handleConfirm}
                        >
                            <Text style={[styles.confirmButtonText, { fontSize: font.chatBody }]}>{t('common.confirm')}</Text>
                        </TouchableOpacity>
                    </View>
                </View>
            </KeyboardAvoidingView>
        </Modal>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    overlay: {
        flex: 1,
        backgroundColor: 'rgba(0, 0, 0, 0.5)',
        justifyContent: 'center',
        alignItems: 'center',
    },
    container: {
        width: '80%',
        backgroundColor: colors.surface,
        borderRadius: 12,
        padding: theme.spacing.l,
    },
    title: {
        fontWeight: '600',
        color: colors.text,
        marginBottom: theme.spacing.m,
        textAlign: 'center',
    },
    input: {
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 8,
        padding: theme.spacing.m,
        color: colors.text,
        marginBottom: theme.spacing.l,
    },
    buttonContainer: {
        flexDirection: 'row',
        justifyContent: 'space-between',
    },
    button: {
        flex: 1,
        padding: theme.spacing.m,
        borderRadius: 8,
        alignItems: 'center',
    },
    cancelButton: {
        backgroundColor: colors.surface,
        marginRight: theme.spacing.s,
    },
    cancelButtonText: {
        color: colors.textSecondary,
        fontWeight: '600',
    },
    confirmButton: {
        backgroundColor: colors.primary,
        marginLeft: theme.spacing.s,
    },
    confirmButtonText: {
        color: colors.onPrimary,
        fontWeight: '600',
    },
}));
