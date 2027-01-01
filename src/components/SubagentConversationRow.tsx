import React, { useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useTranslation } from 'react-i18next';
import type { ConversationRow, ToolEntry } from '../../shared/subagentActivity';
import { themedStyles, useAppColors } from '../utils/appearance';
import type { FontSizeMetrics } from '../utils/fontSize';
import { formatToolSummaryLocalized } from '../utils/toolSummary';

function toolIcon(name: string) {
    switch (name.split('.').pop()) {
        case 'read': case 'read_file': case 'read_image': return 'description';
        case 'write': case 'edit': case 'apply_patch': return 'edit';
        case 'grep': case 'glob': case 'web_search': return 'search';
        case 'web_fetch': return 'language';
        case 'bash': case 'pwsh': case 'run_code': return 'terminal';
        default: return 'build';
    }
}

function toolInput(input?: string): Record<string, unknown> | undefined {
    if (!input) return;
    try {
        const parsed: unknown = JSON.parse(input);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* 长参数的预览可能被截断，仍可展开阅读。 */ }
}

type ToolLayout = { metrics: FontSizeMetrics; onToolToggle?: () => void };

function ToolLine({ tools, metrics, onToolToggle }: ToolLayout & { tools: ToolEntry[] }) {
    const { t, i18n } = useTranslation();
    const colors = useAppColors();
    const styles = getStyles(colors);
    const [expanded, setExpanded] = useState(false);
    const group = tools.length > 1;
    const first = tools[0];
    const names = [...new Set(tools.map(tool => tool.text))];
    const summary = group
        ? t('workRecords.toolCount', { count: tools.length }) + ' · ' +
            names.slice(0, 3).join(i18n.language.startsWith('zh') ? '、' : ', ') + (names.length > 3 ? '…' : '')
        : formatToolSummaryLocalized({ name: first.text, input: toolInput(first.input) }, t);
    const failed = tools.some(tool => tool.result?.failed);
    const failure = failed ? t(group ? 'workRecords.groupHasFailure' : 'assistant.toolStatusFailed') : '';
    const expandable = group || !!first.input || !!first.result?.output;
    const size = { fontSize: metrics.chatBody - 2, lineHeight: metrics.chatLineHeight - 2 };
    const code = [styles.code, { fontSize: metrics.chatCode, lineHeight: metrics.chatLineHeight - 3 }];
    const line = <>
        <Icon name={names.length === 1 ? toolIcon(first.text) : 'layers'} size={16} color={colors.textSecondary}/>
        <Text style={[styles.summary, size]} numberOfLines={expandable ? 1 : undefined}>{summary}</Text>
        {failed && <Text style={[styles.failure, size]}>{failure}</Text>}
        {expandable && <Icon name={expanded ? 'expand-more' : 'chevron-right'} size={18} color={colors.textSecondary}/>}
    </>;
    return <View>
        {expandable ? <Pressable style={styles.line} accessibilityRole="button" accessibilityState={{ expanded }}
            accessibilityLabel={failure ? summary + ' · ' + failure : summary} onPress={() => { onToolToggle?.(); setExpanded(!expanded); }}>
            {line}
        </Pressable> : <View style={styles.line}>{line}</View>}
        {expanded && <View style={styles.indent}>
            {group ? tools.map(tool => <ToolLine key={tool.seq} tools={[tool]} metrics={metrics} onToolToggle={onToolToggle}/>) : <>
                <Text selectable style={[styles.label, size]}>{first.text}</Text>
                {!!first.input && <>
                    <Text style={[styles.label, size]}>{t('assistant.toolDetailInput')}</Text>
                    <Text selectable style={code}>{first.input}</Text>
                </>}
                {!!first.result?.output && <>
                    <Text style={[styles.label, size]}>{t('assistant.toolDetailOutput')}</Text>
                    <Text selectable style={code}>{first.result.output}</Text>
                </>}
            </>}
        </View>}
    </View>;
}

export function SubagentConversationRow({ row, metrics, renderReply, onToolToggle }: ToolLayout & {
    row: ConversationRow; renderReply: (text: string) => React.ReactNode;
}) {
    const styles = getStyles(useAppColors());
    if (row.kind === 'tools') return <ToolLine tools={row.tools} metrics={metrics} onToolToggle={onToolToggle}/>;
    if (row.kind === 'reply') return <View style={styles.reply}>{renderReply(row.text)}</View>;
    return <View style={styles.request}>
        <Text selectable style={[styles.text, { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight }]}>{row.text}</Text>
    </View>;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    request: {
        alignSelf: 'flex-end', maxWidth: '82%', marginVertical: 12, backgroundColor: colors.inputBg,
        paddingVertical: 10, paddingHorizontal: 15, borderRadius: 18,
    },
    text: { color: colors.text },
    reply: { marginVertical: 8, minWidth: 0 },
    line: { flexDirection: 'row', justifyContent: 'flex-start', alignItems: 'center', minHeight: Platform.OS === 'web' ? 34 : 44, gap: 7 },
    summary: { color: colors.textSecondary, flexShrink: 1 },
    failure: { color: colors.dangerText },
    indent: { borderLeftWidth: 1, borderLeftColor: colors.border, marginLeft: 7, paddingLeft: 14, marginBottom: 8 },
    label: { color: colors.textSecondary, marginVertical: 3 },
    code: { color: colors.text, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', marginBottom: 6 },
}));
