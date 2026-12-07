import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import Icon from '@expo/vector-icons/MaterialIcons';
import type { ApprovalRequest } from '../types/assistantProtocol';
import { auxFontSizes, type FontSizeMetrics } from '../utils/fontSize';
import { theme } from '../utils/theme';
import { floatingSurfaceShadow } from './surfaceShadows';

export interface ChatApprovalCardProps {
    approvals: ApprovalRequest[];
    metrics: FontSizeMetrics;
    onRespond: (approvalId: string, approved: boolean, choiceId?: string) => void;
}

/** 主聊天输入区上方的人工审批浮卡，支持多条并发审批单卡分页与显著长期授权按钮。 */
export function ChatApprovalCard({ approvals, metrics, onRespond }: ChatApprovalCardProps) {
    const { t } = useTranslation();
    // 按 approvalId 锚定当前展示项，避免前置审批结束或超时后视图跳变。
    const [selectedId, setSelectedId] = useState<string | null>(null);

    const rawIndex = selectedId ? approvals.findIndex((item) => item.approvalId === selectedId) : -1;
    const currentIndex = rawIndex >= 0 ? rawIndex : 0;
    const currentApproval = approvals[currentIndex];
    if (!currentApproval) {
        return null;
    }

    const bodyFontSize = Math.max(auxFontSizes.secondary, metrics.chatBody - 1);
    const bodyLineHeight = Math.max(19, metrics.chatLineHeight - 2);
    const buttonFontSize = Math.max(14, metrics.chatBody - 1);
    const hasChoices = Boolean(currentApproval.choices?.length);

    return (
        <View testID="chat-approval-card" style={styles.card}>
            <View style={styles.header}>
                <View style={styles.headerLead}>
                    <View style={styles.iconBadge}>
                        <Icon name="verified-user" size={15} color={theme.colors.primaryDark} />
                    </View>
                    <Text style={[styles.title, { fontSize: metrics.chatBody }]}>
                        {t('assistant.approvalRequired', '请求确认')}
                    </Text>
                    {currentApproval.toolName ? (
                        <View testID="approval-tool-badge" style={styles.toolBadge}>
                            <Text style={styles.toolBadgeText} numberOfLines={1}>
                                {currentApproval.toolName}
                            </Text>
                        </View>
                    ) : null}
                </View>

                {approvals.length > 1 ? (
                    <View style={styles.pager}>
                        <TouchableOpacity
                            testID="approval-prev-btn"
                            disabled={currentIndex === 0}
                            accessibilityRole="button"
                            accessibilityLabel={t('assistant.previousApproval', '上一条确认')}
                            accessibilityState={{ disabled: currentIndex === 0 }}
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                            style={styles.pagerBtn}
                            onPress={() => setSelectedId(approvals[currentIndex - 1].approvalId)}
                        >
                            <Icon
                                name="chevron-left"
                                size={18}
                                color={currentIndex === 0 ? theme.colors.chevron : theme.colors.textSecondary}
                            />
                        </TouchableOpacity>
                        <Text testID="approval-queue-counter" style={styles.pagerText}>
                            {`${currentIndex + 1} / ${approvals.length}`}
                        </Text>
                        <TouchableOpacity
                            testID="approval-next-btn"
                            disabled={currentIndex === approvals.length - 1}
                            accessibilityRole="button"
                            accessibilityLabel={t('assistant.nextApproval', '下一条确认')}
                            accessibilityState={{ disabled: currentIndex === approvals.length - 1 }}
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                            style={styles.pagerBtn}
                            onPress={() => setSelectedId(approvals[currentIndex + 1].approvalId)}
                        >
                            <Icon
                                name="chevron-right"
                                size={18}
                                color={currentIndex === approvals.length - 1 ? theme.colors.chevron : theme.colors.textSecondary}
                            />
                        </TouchableOpacity>
                    </View>
                ) : null}
            </View>

            <ScrollView
                key={currentApproval.approvalId}
                style={styles.promptScroll}
                contentContainerStyle={styles.promptContent}
                nestedScrollEnabled
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={true}
            >
                <Text testID="approval-prompt-text" style={[styles.promptText, { fontSize: bodyFontSize, lineHeight: bodyLineHeight }]}>
                    {currentApproval.prompt}
                </Text>
            </ScrollView>

            <View style={styles.primaryRow}>
                <TouchableOpacity
                    testID="approval-reject-btn"
                    style={[styles.primaryBtn, styles.rejectBtn]}
                    activeOpacity={0.75}
                    accessibilityRole="button"
                    onPress={() => onRespond(currentApproval.approvalId, false)}
                >
                    <Text style={[styles.rejectBtnText, { fontSize: buttonFontSize }]}>
                        {t('assistant.reject', '拒绝')}
                    </Text>
                </TouchableOpacity>
                <TouchableOpacity
                    testID="approval-approve-btn"
                    style={[styles.primaryBtn, styles.approveBtn]}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    onPress={() => onRespond(currentApproval.approvalId, true)}
                >
                    <Text style={[styles.approveBtnText, { fontSize: buttonFontSize }]}>
                        {hasChoices ? t('assistant.approveOnce', '允许本次') : t('assistant.approve', '允许')}
                    </Text>
                </TouchableOpacity>
            </View>

            {hasChoices && currentApproval.choices ? (
                <View style={styles.choicesList}>
                    {currentApproval.choices.map((choice) => (
                        <TouchableOpacity
                            key={choice.id}
                            testID={`approval-choice-${choice.id}`}
                            style={styles.choiceBtn}
                            activeOpacity={0.8}
                            accessibilityRole="button"
                            accessibilityLabel={choice.label}
                            onPress={() => onRespond(currentApproval.approvalId, true, choice.id)}
                        >
                            <Icon name="done-all" size={17} color={theme.colors.primaryDark} style={styles.choiceIcon} />
                            <Text style={[styles.choiceBtnText, { fontSize: buttonFontSize }]} numberOfLines={2}>
                                {choice.label}
                            </Text>
                        </TouchableOpacity>
                    ))}
                </View>
            ) : null}
        </View>
    );
}

const styles = StyleSheet.create({
    card: {
        ...floatingSurfaceShadow,
        backgroundColor: theme.colors.surface,
        borderRadius: 20,
        marginHorizontal: 14,
        marginTop: 6,
        marginBottom: 4,
        paddingHorizontal: 14,
        paddingTop: 14,
        paddingBottom: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    headerLead: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        flexWrap: 'wrap',
        gap: 8,
    },
    iconBadge: {
        width: 26,
        height: 26,
        borderRadius: 13,
        backgroundColor: theme.colors.primaryLight,
        alignItems: 'center',
        justifyContent: 'center',
    },
    title: {
        fontWeight: '600',
        color: theme.colors.text,
    },
    toolBadge: {
        backgroundColor: theme.colors.inputBg,
        borderRadius: 8,
        paddingHorizontal: 8,
        paddingVertical: 3,
        maxWidth: '100%',
    },
    toolBadgeText: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.textSecondary,
    },
    pager: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
    },
    pagerBtn: {
        padding: 2,
    },
    pagerText: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.textSecondary,
        fontWeight: '500',
        minWidth: 32,
        textAlign: 'center',
    },
    promptScroll: {
        maxHeight: 136,
        backgroundColor: theme.colors.background,
        borderRadius: 12,
        marginTop: 10,
        marginBottom: 12,
    },
    promptContent: {
        paddingHorizontal: 12,
        paddingVertical: 10,
    },
    promptText: {
        color: theme.colors.text,
    },
    primaryRow: {
        flexDirection: 'row',
        gap: 10,
    },
    primaryBtn: {
        flex: 1,
        minHeight: 42,
        borderRadius: 12,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 12,
        paddingVertical: 10,
    },
    rejectBtn: {
        backgroundColor: theme.colors.inputBg,
    },
    rejectBtnText: {
        color: theme.colors.text,
        fontWeight: '500',
    },
    approveBtn: {
        backgroundColor: theme.colors.primaryDark,
    },
    approveBtnText: {
        color: theme.colors.white,
        fontWeight: '600',
    },
    choicesList: {
        marginTop: 8,
        gap: 8,
    },
    choiceBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: 42,
        borderRadius: 12,
        paddingHorizontal: 14,
        paddingVertical: 10,
        backgroundColor: theme.colors.primaryLight,
        borderWidth: 1,
        borderColor: theme.colors.primary,
    },
    choiceIcon: {
        marginRight: 6,
    },
    choiceBtnText: {
        color: theme.colors.primaryDark,
        fontWeight: '600',
        textAlign: 'center',
        flexShrink: 1,
    },
});
