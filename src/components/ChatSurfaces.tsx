import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import Icon from '@expo/vector-icons/MaterialIcons';
import { themedStyles, useAppColors } from '../utils/appearance';
import type { FontSizeMetrics } from '../utils/fontSize';

/** 服务端稳定错误码 → i18n 键：按码本地化渲染，未知码与历史中文文案按原文兜底显示 */
export const ERROR_CODE_I18N_KEYS: Record<string, string> = {
    task_stopped: 'assistant.errorTaskStopped',
    reply_wait_stopped: 'assistant.errorReplyWaitStopped',
    reply_unconfirmed: 'assistant.errorReplyUnconfirmed',
    approval_timeout: 'assistant.errorApprovalTimeout',
    engine_refusal: 'assistant.errorEngineRefusal',
    engine_error: 'assistant.errorEngineError',
    chatgpt_auth_expired: 'assistant.errorChatGptAuthExpired',
    task_timeout: 'assistant.errorTaskTimeout',
    service_upgrading: 'assistant.errorServiceUpgrading',
    task_cancelled: 'assistant.errorTaskCancelled',
    service_restarted: 'assistant.errorServiceRestarted',
};

export function ChatConnectionGuide({ metrics, onConfigure }: { metrics: FontSizeMetrics; onConfigure: () => void }) {
    const colors = useAppColors();
    const styles = chatSurfaceStyles(colors);
    const { t } = useTranslation();
    return (
        <View style={styles.centerContainer}>
            <View style={styles.guideCard}>
                <View style={styles.iconWrapper}>
                    <Icon name="smart-toy" size={44} color={colors.primary} />
                </View>
                <Text style={[styles.guideTitle, { fontSize: metrics.chatHeading2 }]}>{t('assistant.notConnectedTitle', '尚未连接绿天助理服务')}</Text>
                <Text style={[styles.guideDesc, { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight }]}>
                    {t('assistant.notConnectedDesc', '助理服务运行在您的电脑或 VPS 上，提供常驻后台任务、记忆系统与长连接对话。')}
                </Text>

                <TouchableOpacity
                    style={styles.primaryBtn}
                    onPress={onConfigure}
                    activeOpacity={0.8}
                >
                    <Icon name="settings" size={20} color={colors.onPrimary} />
                    <Text style={[styles.primaryBtnText, { fontSize: metrics.chatBody }]}>{t('assistant.goToConfig', '前往配置服务')}</Text>
                </TouchableOpacity>
            </View>
        </View>
    );
}

export const chatSurfaceStyles = themedStyles(colors => StyleSheet.create({
    centerContainer: {
        flex: 1,
        backgroundColor: colors.background,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 24,
    },
    guideCard: {
        backgroundColor: colors.surface,
        borderRadius: 16,
        padding: 24,
        alignItems: 'center',
        width: '100%',
        maxWidth: 360,
        elevation: 2,
    },
    iconWrapper: {
        width: 72,
        height: 72,
        borderRadius: 36,
        backgroundColor: colors.primaryLight,
        justifyContent: 'center',
        alignItems: 'center',
        marginBottom: 16,
    },
    guideTitle: {
        fontWeight: 'bold',
        color: colors.text,
        marginBottom: 8,
        textAlign: 'center',
    },
    guideDesc: {
        color: colors.textSecondary,
        textAlign: 'center',
        marginBottom: 20,
    },
    primaryBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.primary,
        borderRadius: 10,
        paddingVertical: 12,
        width: '100%',
        marginBottom: 12,
    },
    primaryBtnText: {
        color: colors.onPrimary,
        fontWeight: '600',
        marginLeft: 8,
    },
    bubble: {
        borderRadius: 20,
        paddingHorizontal: 16,
        paddingVertical: 12,
    },
    userBubble: {
        backgroundColor: colors.userBubble,
    },
    assistantBubble: {
        alignSelf: 'flex-start',
        backgroundColor: colors.surface,
        maxWidth: '100%',
        minWidth: 48,
    },
}));
