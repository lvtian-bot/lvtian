import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import Icon from '@expo/vector-icons/MaterialIcons';
import type { ApprovalRequest } from '../types/assistantProtocol';
import { buildApprovalPresentation, type ApprovalIconKind } from '../utils/approvalPresentation';
import { useAppColors, themedStyles } from '../utils/appearance';
import { auxFontSizes, type FontSizeMetrics } from '../utils/fontSize';
import type { AppColors } from '../utils/theme';
import { floatingSurfaceShadow } from './surfaceShadows';

export interface ChatApprovalCardProps {
    approvals: ApprovalRequest[];
    metrics: FontSizeMetrics;
    onRespond: (approvalId: string, approved: boolean, choiceId?: string) => void;
}

const LONG_DESCRIPTION_CHAR_THRESHOLD = 120;
const LONG_DESCRIPTION_LINE_THRESHOLD = 4;

type MaterialIconName = React.ComponentProps<typeof Icon>['name'];

function resolveIconAppearance(
    kind: ApprovalIconKind,
    colors: AppColors,
): { name: MaterialIconName; bg: string; fg: string } {
    switch (kind) {
        case 'calendar':
            return { name: 'event', bg: colors.primaryLight, fg: colors.primaryDark };
        case 'mail':
            return { name: 'mail-outline', bg: colors.warnBg, fg: colors.warnText };
        case 'tasks':
            return { name: 'task-alt', bg: colors.successBg, fg: colors.successText };
        case 'drive':
            return { name: 'folder-open', bg: colors.inputBg, fg: colors.text };
        case 'terminal':
            return { name: 'terminal', bg: colors.inputBg, fg: colors.text };
        case 'file':
            return { name: 'description', bg: colors.inputBg, fg: colors.text };
        case 'web':
            return { name: 'language', bg: colors.primaryLight, fg: colors.primaryDark };
        case 'default':
        default:
            return { name: 'verified-user', bg: colors.primaryLight, fg: colors.primaryDark };
    }
}

function isLongDescription(text: string): boolean {
    if (text.length > LONG_DESCRIPTION_CHAR_THRESHOLD) return true;
    const lines = text.split(/\r?\n/);
    return lines.length > LONG_DESCRIPTION_LINE_THRESHOLD;
}

/** 主聊天输入区上方的人工审批浮卡（Muse 风格）：柔和图标、中文问句、浅灰参数块、上下全宽药丸按钮。 */
export function ChatApprovalCard({ approvals, metrics, onRespond }: ChatApprovalCardProps) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    // 按 approvalId 锚定当前展示项与展开状态，避免前置审批结束或超时后视图跳变或状态串扰。
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [expandedDetailId, setExpandedDetailId] = useState<string | null>(null);
    const [expandedChoicesId, setExpandedChoicesId] = useState<string | null>(null);

    const rawIndex = selectedId ? approvals.findIndex((item) => item.approvalId === selectedId) : -1;
    const currentIndex = rawIndex >= 0 ? rawIndex : 0;
    const currentApproval = approvals[currentIndex];
    if (!currentApproval) {
        return null;
    }

    const presentation = buildApprovalPresentation(currentApproval, t);
    const iconAppearance = resolveIconAppearance(presentation.icon, colors);
    const hasChoices = Boolean(currentApproval.choices?.length);
    const isDetailExpanded = expandedDetailId === currentApproval.approvalId;
    const isChoicesExpanded = expandedChoicesId === currentApproval.approvalId;
    const showDetailToggle = isLongDescription(presentation.description);

    const titleFontSize = metrics.chatBody + 1;
    const titleLineHeight = metrics.chatLineHeight + 1;
    const bodyFontSize = Math.max(auxFontSizes.secondary, metrics.chatBody - 1);
    const bodyLineHeight = Math.max(20, metrics.chatLineHeight - 1);
    const buttonFontSize = Math.max(15, metrics.chatBody);
    const fieldFontSize = Math.max(auxFontSizes.secondary, metrics.chatBody - 1);
    const fieldLineHeight = Math.max(19, metrics.chatLineHeight - 2);

    return (
        <View testID="chat-approval-card" style={styles.card}>
            <View style={styles.header}>
                <View style={[styles.iconBadge, { backgroundColor: iconAppearance.bg }]}>
                    <Icon name={iconAppearance.name} size={22} color={iconAppearance.fg} />
                </View>
                <Text
                    testID="approval-title"
                    style={[styles.title, { fontSize: titleFontSize, lineHeight: titleLineHeight }]}
                >
                    {presentation.title}
                </Text>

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
                                color={currentIndex === 0 ? colors.chevron : colors.textSecondary}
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
                                color={currentIndex === approvals.length - 1 ? colors.chevron : colors.textSecondary}
                            />
                        </TouchableOpacity>
                    </View>
                ) : null}
            </View>

            <ScrollView
                key={currentApproval.approvalId}
                style={[styles.contentScroll, isDetailExpanded && styles.contentScrollExpanded]}
                nestedScrollEnabled
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={true}
            >
                {presentation.description ? (
                    <Text
                        testID="approval-prompt-text"
                        numberOfLines={showDetailToggle && !isDetailExpanded ? LONG_DESCRIPTION_LINE_THRESHOLD : undefined}
                        style={[styles.promptText, { fontSize: bodyFontSize, lineHeight: bodyLineHeight }]}
                    >
                        {presentation.description}
                    </Text>
                ) : null}

                {showDetailToggle ? (
                    <TouchableOpacity
                        testID="approval-detail-toggle"
                        style={styles.detailToggle}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                        onPress={() =>
                            setExpandedDetailId(isDetailExpanded ? null : currentApproval.approvalId)
                        }
                    >
                        <Text style={styles.detailToggleText}>
                            {isDetailExpanded
                                ? t('assistant.approvalToggleLess', '收起')
                                : t('assistant.approvalToggleMore', '查看详情')}
                        </Text>
                    </TouchableOpacity>
                ) : null}

                {presentation.fields.length > 0 ? (
                    <View testID="approval-fields" style={styles.fieldsCard}>
                        {presentation.fields.map((field, index) => (
                            <View key={`${field.label}-${index}`} style={styles.fieldRow}>
                                <Text
                                    style={[
                                        styles.fieldLabel,
                                        { fontSize: fieldFontSize, lineHeight: fieldLineHeight },
                                    ]}
                                    numberOfLines={1}
                                >
                                    {field.label}
                                </Text>
                                <Text
                                    style={[
                                        styles.fieldValue,
                                        { fontSize: fieldFontSize, lineHeight: fieldLineHeight },
                                    ]}
                                >
                                    {field.value}
                                </Text>
                            </View>
                        ))}
                    </View>
                ) : null}
            </ScrollView>

            <View style={styles.divider} />

            <View style={styles.actionsColumn}>
                <TouchableOpacity
                    testID="approval-approve-btn"
                    style={[styles.pillBtn, styles.approveBtn]}
                    activeOpacity={0.82}
                    accessibilityRole="button"
                    onPress={() => onRespond(currentApproval.approvalId, true)}
                >
                    <Text style={[styles.approveBtnText, { fontSize: buttonFontSize }]}>
                        {presentation.approveLabel}
                    </Text>
                </TouchableOpacity>
                <TouchableOpacity
                    testID="approval-reject-btn"
                    style={[styles.pillBtn, styles.rejectBtn]}
                    activeOpacity={0.75}
                    accessibilityRole="button"
                    onPress={() => onRespond(currentApproval.approvalId, false)}
                >
                    <Text style={[styles.rejectBtnText, { fontSize: buttonFontSize }]}>
                        {presentation.rejectLabel}
                    </Text>
                </TouchableOpacity>
            </View>

            {hasChoices && currentApproval.choices ? (
                <View style={styles.choicesSection}>
                    <TouchableOpacity
                        testID="approval-choices-toggle"
                        style={styles.choicesToggle}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                        accessibilityState={{ expanded: isChoicesExpanded }}
                        onPress={() =>
                            setExpandedChoicesId(isChoicesExpanded ? null : currentApproval.approvalId)
                        }
                    >
                        <Text style={styles.choicesToggleText}>
                            {t('assistant.approvalAlwaysAllowToggle', '始终允许此类操作')}
                        </Text>
                        <Icon
                            name={isChoicesExpanded ? 'expand-less' : 'expand-more'}
                            size={18}
                            color={colors.primaryDark}
                        />
                    </TouchableOpacity>

                    {isChoicesExpanded ? (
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
                                    <Text
                                        style={[styles.choiceBtnText, { fontSize: bodyFontSize }]}
                                        numberOfLines={2}
                                    >
                                        {choice.label}
                                    </Text>
                                </TouchableOpacity>
                            ))}
                        </View>
                    ) : null}
                </View>
            ) : null}
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    card: {
        ...floatingSurfaceShadow,
        backgroundColor: colors.surface,
        borderRadius: 24,
        marginHorizontal: 14,
        marginTop: 8,
        marginBottom: 8,
        paddingHorizontal: 20,
        paddingTop: 20,
        paddingBottom: 18,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.hairline,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 12,
    },
    iconBadge: {
        width: 40,
        height: 40,
        borderRadius: 12,
        alignItems: 'center',
        justifyContent: 'center',
    },
    title: {
        flex: 1,
        fontWeight: '600',
        color: colors.text,
        alignSelf: 'center',
    },
    pager: {
        flexDirection: 'row',
        alignItems: 'center',
        alignSelf: 'flex-start',
        gap: 2,
        marginTop: 2,
    },
    pagerBtn: {
        padding: 2,
    },
    pagerText: {
        fontSize: auxFontSizes.caption,
        color: colors.textSecondary,
        fontWeight: '500',
        minWidth: 30,
        textAlign: 'center',
    },
    contentScroll: {
        maxHeight: 180,
    },
    contentScrollExpanded: {
        maxHeight: 260,
    },
    promptText: {
        color: colors.text,
        marginTop: 14,
    },
    detailToggle: {
        alignSelf: 'flex-start',
        paddingTop: 6,
        paddingBottom: 2,
    },
    detailToggleText: {
        fontSize: auxFontSizes.secondary,
        color: colors.primaryDark,
        fontWeight: '500',
    },
    fieldsCard: {
        backgroundColor: colors.inputBg,
        borderRadius: 16,
        paddingHorizontal: 16,
        paddingVertical: 14,
        marginTop: 12,
        gap: 10,
    },
    fieldRow: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 12,
    },
    fieldLabel: {
        width: 72,
        color: colors.textSecondary,
    },
    fieldValue: {
        flex: 1,
        color: colors.text,
    },
    divider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: colors.divider,
        marginTop: 16,
        marginBottom: 14,
    },
    actionsColumn: {
        gap: 10,
    },
    pillBtn: {
        width: '100%',
        minHeight: 46,
        borderRadius: 23,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 16,
        paddingVertical: 12,
    },
    approveBtn: {
        backgroundColor: colors.primaryDark,
    },
    approveBtnText: {
        color: colors.onPrimary,
        fontWeight: '600',
    },
    rejectBtn: {
        backgroundColor: colors.inputBg,
    },
    rejectBtnText: {
        color: colors.text,
        fontWeight: '500',
    },
    choicesSection: {
        marginTop: 10,
    },
    choicesToggle: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 6,
        gap: 2,
    },
    choicesToggleText: {
        fontSize: auxFontSizes.secondary,
        color: colors.primaryDark,
        fontWeight: '500',
    },
    choicesList: {
        marginTop: 6,
        gap: 8,
    },
    choiceBtn: {
        minHeight: 42,
        borderRadius: 14,
        paddingHorizontal: 14,
        paddingVertical: 10,
        backgroundColor: colors.primaryLight,
        alignItems: 'center',
        justifyContent: 'center',
    },
    choiceBtnText: {
        color: colors.primaryDark,
        fontWeight: '500',
        textAlign: 'center',
    },
}));
