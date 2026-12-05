import React, { useContext } from 'react';
import {
    Modal,
    View,
    Text,
    StyleSheet,
    Pressable,
    ScrollView,
    KeyboardAvoidingView,
    Platform,
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { theme } from '../../utils/theme';
import { useSettingsFont } from './useSettingsFont';

interface SettingsSheetProps {
    visible: boolean;
    title: string;
    onClose: () => void;
    /** 为 false 时点击遮罩与返回键不关闭，用于表单提交进行中 */
    dismissable?: boolean;
    placement?: 'center' | 'bottom';
    footer?: React.ReactNode;
    children: React.ReactNode;
}

export const SettingsSheet: React.FC<SettingsSheetProps> = ({
    visible,
    title,
    onClose,
    dismissable = true,
    placement = 'center',
    footer,
    children,
}) => {
    const font = useSettingsFont();
    const bottom = useContext(SafeAreaInsetsContext)?.bottom ?? 0;

    const requestClose = () => {
        if (dismissable) onClose();
    };

    if (!visible) return null;

    // Android 的 RN Modal 窗口使用 adjustResize，布局高度会随键盘缩小。
    // iOS 由满高容器避让，弹窗在剩余空间继续居中，内容滚动且底部操作可见。
    const atBottom = placement === 'bottom';
    return (
        <Modal transparent visible={visible} animationType="fade" onRequestClose={requestClose}>
            <View style={styles.overlay}>
                <Pressable accessible={false} style={StyleSheet.absoluteFill} onPress={requestClose} />
                <KeyboardAvoidingView
                    behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                    pointerEvents="box-none"
                    style={[styles.availableSpace, atBottom && styles.bottom]}
                >
                    <View style={[styles.dialog, atBottom && styles.bottomDialog, atBottom && { paddingBottom: Math.max(bottom, 12) }]}>
                        <Text style={[styles.dialogTitle, { fontSize: font.chatBody }]}>{title}</Text>
                        <ScrollView
                            keyboardShouldPersistTaps="handled"
                            style={styles.scroll}
                            contentContainerStyle={styles.dialogContent}
                        >
                            {children}
                        </ScrollView>
                        {footer ? <View style={styles.footer}>{footer}</View> : null}
                    </View>
                </KeyboardAvoidingView>
            </View>
        </Modal>
    );
};

const styles = StyleSheet.create({
    overlay: {
        flex: 1,
        backgroundColor: 'rgba(15, 23, 42, 0.42)',
    },
    availableSpace: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        paddingVertical: 16,
    },
    bottom: {
        justifyContent: 'flex-end',
        paddingBottom: 0,
    },
    dialog: {
        width: '86%',
        maxWidth: 400,
        maxHeight: '100%',
        backgroundColor: theme.colors.surface,
        borderRadius: 16,
        paddingTop: 14,
        paddingBottom: 10,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: 0.18,
        shadowRadius: 16,
        elevation: 12,
    },
    bottomDialog: {
        width: '100%',
        borderBottomLeftRadius: 0,
        borderBottomRightRadius: 0,
    },
    dialogTitle: {
        fontWeight: '600',
        color: theme.colors.text,
        textAlign: 'center',
        paddingHorizontal: 18,
        paddingBottom: 10,
    },
    scroll: { flexGrow: 0, flexShrink: 1 },
    dialogContent: {
        paddingHorizontal: 14,
        paddingBottom: 4,
    },
    footer: { paddingHorizontal: 14, paddingBottom: 4 },
});
