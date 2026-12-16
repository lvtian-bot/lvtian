import React, { useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useTranslation } from 'react-i18next';
import type { QuickReplyChoice } from '../services/chatQuickReplies';
import type { QuestionAnswer, QuestionRequest, ToolCallState } from '../types/assistantProtocol';
import { themedStyles, useAppColors } from '../utils/appearance';
import type { FontSizeMetrics } from '../utils/fontSize';

interface QuickRepliesProps {
    items: string[];
    choice?: QuickReplyChoice;
    ready: boolean;
    metrics: FontSizeMetrics;
    onSend: (text: string) => void;
}

export function QuickReplies({ items, choice, ready, metrics, onSend }: QuickRepliesProps) {
    const styles = getStyles(useAppColors());
    return <View style={styles.chips} testID="quick-replies">
        {items.map((text, index) => {
            const selected = choice?.selected.has(text) ?? false;
            const muted = choice?.accepted && !selected;
            const disabled = !ready || !!choice && !(choice.retryId && selected);
            return <TouchableOpacity key={text} testID={'quick-reply-' + index} accessibilityRole="button"
                accessibilityLabel={text} accessibilityState={{ selected, disabled }} disabled={disabled}
                style={[styles.chip, muted && styles.mutedChip]} onPress={() => !disabled && onSend(text)}>
                <Text style={[styles.link, muted && styles.hint, { fontSize: metrics.chatBody - 2 }]}>{selected ? '✓ ' : ''}{text}</Text>
            </TouchableOpacity>;
        })}
    </View>;
}

interface Draft {
    selected: string[];
    custom: string;
    writing: boolean;
    skipped: boolean;
}

export interface QuestionDraft {
    page: number;
    entries: Draft[];
    submitted?: QuestionRequest;
}

interface QuestionProps {
    request: QuestionRequest;
    drafts: Map<string, QuestionDraft>;
    metrics: FontSizeMetrics;
    online: boolean;
    onAnswer: (id: string, answers: QuestionAnswer[]) => boolean;
}

const recommendation = /\s*[(（](?:recommended|推荐)[)）]\s*$/iu;

/** 每一组只提交一次。草稿跟随原生请求，列表回收单元格时不丢失。 */
export function ChatQuestionBubble({ request, drafts, metrics, online, onAnswer }: QuestionProps) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const { requestId, questions } = request;
    const [state, setState] = useState<QuestionDraft>(() => drafts.get(requestId) ?? {
        page: 0, entries: questions.map(q => ({ selected: [], custom: '', writing: !q.options?.length, skipped: false })),
    });
    const { entries, page } = state;
    const question = questions[page];
    const answer = entries[page];
    const busy = state.submitted === request;
    const last = page === questions.length - 1;
    const ready = answer.skipped || answer.selected.length > 0 || (answer.writing && !!answer.custom.trim());
    const update = (patch: Partial<QuestionDraft>) => {
        const next = { ...state, ...patch };
        drafts.set(requestId, next);
        setState(next);
    };
    const withAnswer = (patch: Partial<Draft>) => {
        const changed = entries.slice();
        changed[page] = { ...answer, skipped: false, ...patch };
        return changed;
    };
    const edit = (patch: Partial<Draft>) => update({ entries: withAnswer(patch) });
    const advance = (nextEntries: Draft[]) => {
        const current = drafts.get(requestId);
        if (current?.submitted === request || (current && current.page !== page)) return;
        if (!last) return update({ entries: nextEntries, page: page + 1 });
        const answers = questions.map((q, i) => {
            const { selected, custom, writing, skipped } = nextEntries[i];
            return { id: q.id, selected: skipped ? [] : selected,
                ...(!skipped && writing && custom.trim() && { custom: custom.trim() }) };
        });
        const sent = online && onAnswer(requestId, answers);
        update({ entries: nextEntries, submitted: sent ? request : undefined });
    };
    // 单选直接使用本次选择，避免提交上一帧的答案。末题未送达时保留手动重试入口。
    const showSubmit = question.multiSelect || answer.writing || answer.skipped || (last && ready);
    const body = { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight };
    const disabled = !ready || busy || (last && !online);
    return <View style={styles.question} testID={'question-' + requestId}>
        <Text style={styles.link}>{t('assistant.needsAnswer')}{questions.length > 1 ? '  ' + (page + 1) + '/' + questions.length : ''}</Text>
        {!!question.header && <Text style={styles.hint}>{question.header}</Text>}
        <Text style={[styles.body, body]}>{question.question}</Text>
        {!!question.detail && <Text style={styles.hint}>{question.detail}</Text>}
        {question.multiSelect && <Text style={styles.hint}>{t('assistant.multiSelect')}</Text>}
        {question.options?.map(({ label, description }, index) => {
            const value = label.replace(recommendation, '') || label;
            const checked = !answer.skipped && answer.selected.includes(value);
            const icon = question.multiSelect ? (checked ? 'check-box' : 'check-box-outline-blank')
                : (checked ? 'radio-button-checked' : 'radio-button-unchecked');
            return <TouchableOpacity key={index} testID={'question-option-' + index} disabled={busy}
                accessibilityRole={question.multiSelect ? 'checkbox' : 'radio'} accessibilityState={{ checked }}
                style={[styles.option, checked && styles.checked]} onPress={() => {
                    if (question.multiSelect) {
                        edit({ selected: checked ? answer.selected.filter(v => v !== value) : [...answer.selected, value] });
                    } else {
                        advance(withAnswer({ selected: [value], writing: false }));
                    }
                }}>
                <Icon name={icon} size={19} color={checked ? colors.primaryDark : colors.textSecondary} />
                <View style={styles.optionText}>
                    <Text style={[styles.body, body]}>{value}{value !== label && <Text style={styles.link}>  {t('assistant.questionRecommended')}</Text>}</Text>
                    {!!description && <Text style={styles.hint}>{description}</Text>}
                </View>
            </TouchableOpacity>;
        })}
        <View style={styles.actions}>
            {!!question.options?.length && <TouchableOpacity disabled={busy} style={styles.action} accessibilityRole="button"
                testID="question-other" onPress={() => edit({ writing: !answer.writing, selected: question.multiSelect ? answer.selected : [] })}>
                <Text style={styles.link}>{t(answer.writing ? 'assistant.cancelCustom' : question.multiSelect ? 'assistant.addDetails' : 'assistant.fillOwn')}</Text>
            </TouchableOpacity>}
            <TouchableOpacity disabled={busy} style={styles.action} accessibilityRole="button"
                testID="question-skip" onPress={() => edit({ skipped: !answer.skipped })}>
                <Text style={styles.hint}>{t(answer.skipped ? 'assistant.undoSkip' : 'assistant.skipQuestion')}</Text>
            </TouchableOpacity>
        </View>
        {answer.writing && !answer.skipped && <TextInput multiline editable={!busy} testID="question-input"
            style={[styles.input, body]} value={answer.custom} onChangeText={custom => edit({ custom })}
            placeholder={t('assistant.fillAnswer')} placeholderTextColor={colors.textSecondary} />}
        {!online && <Text style={styles.hint}>{t('assistant.questionOffline')}</Text>}
        {(page > 0 || showSubmit) && <View style={styles.actions}>
            {page > 0 && <TouchableOpacity testID="question-previous" disabled={busy} accessibilityRole="button" style={styles.action}
                onPress={() => update({ page: page - 1 })}><Text style={styles.link}>{t('assistant.previousQuestion')}</Text></TouchableOpacity>}
            {showSubmit && <TouchableOpacity accessibilityRole="button" testID="question-submit" disabled={disabled}
                onPress={() => ready && advance(entries)}
                style={[styles.submit, disabled && styles.inactive]}>
                <Text style={disabled ? styles.hint : styles.submitText}>
                    {t(busy ? 'assistant.answerSending' : last ? 'assistant.submitAnswer' : 'assistant.nextQuestion')}
                </Text>
            </TouchableOpacity>}
        </View>}
    </View>;
}

export function AnsweredQuestions({ tools }: { tools: ToolCallState[] }) {
    const styles = getStyles(useAppColors());
    const { t } = useTranslation();
    return <>{tools.map(tool => tool.answeredQuestions?.length ? (
        <View style={styles.answered} key={tool.id}>
            {tool.answeredQuestions.map(({ question, answers }, i) => <View key={i}>
                <Text style={styles.hint}>{question}</Text>
                <Text style={styles.body}>{answers.length ? answers.join(' · ') : t('assistant.skippedQuestion')}</Text>
            </View>)}
        </View>
    ) : null)}</>;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    chips: { alignSelf: 'stretch', direction: 'ltr', flexDirection: 'row-reverse', flexWrap: 'wrap', gap: 6 },
    chip: { justifyContent: 'center', minHeight: 40, maxWidth: '100%', paddingHorizontal: 11, paddingVertical: 6,
        backgroundColor: colors.surface, borderColor: colors.primary, borderWidth: StyleSheet.hairlineWidth, borderRadius: 21 },
    mutedChip: { borderColor: colors.border },
    question: { width: '100%', backgroundColor: colors.surface, borderRadius: 16, padding: 14, gap: 7 },
    answered: { backgroundColor: colors.userBubble, borderRadius: 16, padding: 12, gap: 8, alignSelf: 'flex-end' },
    option: { minHeight: 46, flexDirection: 'row', gap: 10, paddingHorizontal: 11, paddingVertical: 8,
        borderRadius: 12, borderWidth: 1, borderColor: colors.border, alignItems: 'center' },
    checked: { borderColor: colors.primary, backgroundColor: colors.primaryLight },
    optionText: { flex: 1 },
    body: { color: colors.text },
    hint: { color: colors.textSecondary, fontSize: 13 },
    link: { color: colors.primaryDark, fontSize: 14, fontWeight: '500' },
    input: { minHeight: 44, maxHeight: 130, borderRadius: 10, paddingHorizontal: 11, paddingVertical: 8,
        color: colors.text, backgroundColor: colors.inputBg },
    actions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
    action: { minHeight: 42, minWidth: 44, justifyContent: 'center' },
    submit: { flex: 1, backgroundColor: colors.primaryDark, minHeight: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 22 },
    submitText: { color: colors.onPrimary, fontWeight: '600' },
    inactive: { backgroundColor: colors.primaryLight },
}));
