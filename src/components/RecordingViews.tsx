import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, FlatList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../types/navigation';
import type { LocalRecording } from '../services/FileSystemService';
import type { RecordingDownload } from '../services/recordingLibrary';
import { transferRecording } from '../services/recordingCloud';
import { useRecordingTransfers } from '../services/recordingTransfers';
import type { RecordingSegment } from '../../server/src/recordingTranscript';
import { watchRecordingNotes, type RecordingNotes } from '../services/recordingTranscription';
import { themedStyles, useAppColors } from '../utils/appearance';
import { formatRecordingTime } from '../utils/recordingTime';
import { recordingTranscriptBlocks } from '../utils/recordingTranscript';
import { getFontSizeMetrics } from '../utils/fontSize';
import { useSettingsStore } from '../store/useSettingsStore';
import { ChatMarkdownBubble, ChatTableViewport } from './ChatMarkdownBubble';
import { PageStatus } from './PageStatusSlot';
import { usePageFeedback } from './TabRefreshIndicator';
import { usePageNetwork } from '../hooks/usePageRefresh';
import { needsPageRefresh } from '../services/pageRefresh';
import { useSettingsFont } from './settings';

interface Props {
    recording: LocalRecording | RecordingDownload;
    currentTime?: number;
    playFrom?: (seconds: number) => void;
    initialTab?: RecordingTab;
    onSelect?: (tab: RecordingTab) => void;
    children: React.ReactNode;
}
const tabs = ['waveform', 'summary', 'transcript'] as const;
export type RecordingTab = typeof tabs[number];

export function DownloadWaveform({ id, download }: { id: string; download: RecordingDownload }) {
    const styles = getStyles(useAppColors());
    const { t } = useTranslation();
    const transfer = useRecordingTransfers(state => state.items[id]);
    const { title, startedAt } = download.recording;
    return (
        <View style={styles.empty}>
            <Text style={styles.notice}>{t('recordings.downloadToPlay')}</Text>
            {transfer && 'progress' in transfer ? <ActivityIndicator accessibilityRole="progressbar"
                accessibilityValue={{ min: 0, max: 100, now: transfer.progress }} /> : <>
                {transfer && <Text accessibilityRole="alert" style={styles.notice}>{t('browser.error.downloadFailed')}</Text>}
                <Pressable accessibilityRole="button" style={styles.button}
                    onPress={() => transferRecording({ id, title, startedAt, download })}>
                    <Text style={styles.buttonText}>{t('recordings.downloadRecording')}</Text>
                </Pressable>
            </>}
        </View>
    );
}

function activeIndex(items: readonly Pick<RecordingSegment, 'start' | 'end'>[], position: number) {
    let low = 0;
    let high = items.length;
    while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (items[mid].start <= position) low = mid + 1;
        else high = mid;
    }
    for (let index = low - 1; index >= 0; index--) {
        if (items[index].end > position) return index;
    }
    return -1;
}

const RecordingMarkdown = React.memo(function MarkdownBody({ text }: { text: string }) {
    const metrics = getFontSizeMetrics(useSettingsStore(state => state.fontSize));
    return <ChatMarkdownBubble text={text} metrics={metrics} plain blockImages />;
});

const NoteDocument = React.memo(function ScrollableNote({ text }: { text: string }) {
    const styles = getStyles(useAppColors());
    // 与聊天共用同一套 Markdown 渲染，表格、代码块等样式保持一致。
    return (
        <ChatTableViewport style={styles.page}>
            <ScrollView style={styles.page} contentContainerStyle={styles.summary}>
                <RecordingMarkdown text={text} />
            </ScrollView>
        </ChatTableViewport>
    );
});

const ImportedTranscript = React.memo(function TranscriptWithTimestamps({ text, currentTime, playFrom }: {
    text: string;
    currentTime?: number;
    playFrom?: Props['playFrom'];
}) {
    const styles = getStyles(useAppColors());
    const font = useSettingsFont();
    const blocks = useMemo(() => recordingTranscriptBlocks(text), [text]);
    const segments = useMemo(() => blocks.filter(block => 'start' in block).sort((a, b) => a.start - b.start), [blocks]);
    const active = currentTime === undefined ? undefined : segments[activeIndex(segments, currentTime * 1000)];
    if (blocks.length === 1 && 'markdown' in blocks[0]) return <NoteDocument text={text} />;

    return (
        <ChatTableViewport style={styles.page}>
            <FlatList data={blocks} style={styles.page} contentContainerStyle={styles.list}
                keyExtractor={(_, index) => String(index)} extraData={active}
                renderItem={({ item }) => 'markdown' in item ? (
                    <View style={styles.segment}><RecordingMarkdown text={item.markdown} /></View>
                ) : (
                    <Pressable disabled={!playFrom} onPress={() => playFrom?.(item.start / 1000)}
                        accessibilityRole="button" accessibilityState={{ selected: item === active }}
                        style={[styles.segment, item === active && styles.highlight]}>
                        <Text style={styles.time}>{item.label}</Text>
                        <Text style={[styles.body, { fontSize: font.chatBody, lineHeight: font.chatLineHeight }]}>{item.text}</Text>
                    </Pressable>
                )} />
        </ChatTableViewport>
    );
});

const stepPhases = ['archiving', 'uploading', 'transcribing', 'summarizing'] as const;

function Steps({ notes }: { notes: RecordingNotes }) {
    const styles = getStyles(useAppColors());
    const { t } = useTranslation();
    const [now, setNow] = useState(Date.now());
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, []);
    const current = stepPhases.indexOf(notes.phase as typeof stepPhases[number]);
    const seconds = (from: number) => Math.max(0, Math.floor((now - from) / 1000));
    const elapsed = notes.transcribingSince === undefined ? 0 : seconds(notes.transcribingSince);
    return (
        <View style={styles.steps}>
            {stepPhases.map((step, index) => {
                if (step === 'archiving' && !notes.upload) return null;
                const done = index < current;
                const doing = index === current;
                return (
                    <View key={step} style={styles.step}>
                        <Text style={[styles.mark, done && styles.markDone]}>{done ? '✓' : doing ? '…' : '○'}</Text>
                        <View style={styles.stepText}>
                            <Text style={[styles.stepTitle, !done && !doing && styles.pending]}
                                accessibilityLiveRegion={doing ? 'polite' : undefined}>{t(`recordings.step_${step}`)}</Text>
                            {step === 'transcribing' && doing && (notes.transcribingSince !== undefined || notes.checkedAt !== undefined) && (
                                <Text style={styles.notice}>
                                    {notes.transcribingSince === undefined ? '' : t('recordings.elapsed', { minutes: Math.floor(elapsed / 60), seconds: elapsed % 60 })}
                                    {notes.transcribingSince !== undefined && notes.checkedAt !== undefined ? '　' : ''}
                                    {notes.checkedAt === undefined ? '' : t('recordings.checkedAgo', { seconds: seconds(notes.checkedAt) })}
                                </Text>
                            )}
                        </View>
                    </View>
                );
            })}
        </View>
    );
}

export function RecordingViews({ recording, currentTime, playFrom, initialTab, onSelect, children }: Props) {
    const styles = getStyles(useAppColors());
    const font = useSettingsFont();
    const { t } = useTranslation();
    const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
    const remote = 'server' in recording;
    const [selection, select] = useState(initialTab);
    const [notes, setNotes] = useState<RecordingNotes>({ phase: 'loading' });
    const unsubscribe = useRef<() => void>(undefined);
    const last = useRef<number>(undefined);
    const visible = useRef(false);
    const running = useRef(false);
    const run = useCallback((action: 'open' | 'start' | 'restart') => {
        if (action === 'open' && running.current) return;
        unsubscribe.current?.();
        running.current = true;
        last.current = undefined;
        unsubscribe.current = watchRecordingNotes(recording, next => {
            running.current = next.phase === 'loading' || (stepPhases as readonly string[]).includes(next.phase);
            if (!running.current && next.phase !== 'readFailed' && next.phase !== 'needSettings') last.current = performance.now();
            setNotes(previous => next.phase === 'loading' && !next.summary && !next.transcript
                ? { ...previous, ...next } : next);
        }, action);
    }, [recording]);
    const offline = usePageNetwork(() => {
        last.current = undefined;
        if (visible.current) run('open');
    });
    useFocusEffect(useCallback(() => {
        const enter = () => {
            visible.current = true;
            if (needsPageRefresh(last.current)) run('open');
        };
        if (AppState.currentState !== 'background' && AppState.currentState !== 'inactive') enter();
        const app = AppState.addEventListener('change', state => {
            if (state === 'active') enter();
            else visible.current = false;
        });
        return () => {
            app.remove();
            visible.current = false;
            running.current = false;
            unsubscribe.current?.();
        };
    }, [run]));
    const { summary, segments, transcript, phase } = notes;
    const resolvingTab = phase === 'loading' && notes.hasSummary === undefined;
    const processing = (stepPhases as readonly string[]).includes(phase);
    const selected = selection ?? (summary || notes.hasSummary ? 'summary' : transcript || segments ? 'transcript'
        : processing || (remote && phase === 'readFailed') ? 'summary' : resolvingTab ? undefined : 'waveform');
    const busy = phase === 'loading' || processing;
    const feedback = usePageFeedback({
        hasData: !!(summary || transcript || segments), offline, failed: phase === 'readFailed',
        busy: phase === 'loading', onRefresh: () => run('open'),
    });
    const active = segments && currentTime !== undefined ? activeIndex(segments, currentTime * 1000) : -1;
    const message = phase === 'loading' ? t('common.loading')
        : remote && phase === 'transcriptOnly' ? t('browser.emptyTitle')
        : phase === 'ready' || phase === 'transcriptOnly' ? '' : t(`recordings.${phase}`);
    const label = phase === 'needSettings' ? t('recordings.settings') : phase === 'ready' ? t('recordings.transcribe')
        : phase === 'uncertain' ? t('recordings.restart') : t('common.retry');
    return (
        <View style={styles.page}>
            <PageStatus>{feedback.indicator}</PageStatus>
            <View style={styles.tabs} accessibilityRole="tablist">
                {tabs.map(tab => (
                    <Pressable key={tab} accessibilityRole="tab" accessibilityLabel={t(`recordings.${tab}`)}
                        accessibilityState={{ selected: selected === tab }} onPress={() => { select(tab); onSelect?.(tab); }}
                        style={[styles.tab, tab === selected && styles.selected]}>
                        <Text style={[styles.label, tab === selected && styles.active]}>{t(`recordings.${tab}`)}</Text>
                    </Pressable>
                ))}
            </View>
            {selected === 'waveform' ? (
                <ScrollView contentContainerStyle={styles.waveform}>{children}</ScrollView>
            ) : feedback.emptyError ?? (selected === 'summary' && summary && (remote || !processing) ? (
                <NoteDocument text={summary} />
            ) : selected === 'transcript' && segments ? (
                <FlatList data={segments} style={styles.page} contentContainerStyle={styles.list}
                    keyExtractor={(_, index) => String(index)} extraData={active}
                    renderItem={({ item, index }) => (
                        <Pressable disabled={!playFrom} onPress={() => playFrom?.(item.start / 1000)}
                            accessibilityRole="button" accessibilityState={{ selected: index === active }}
                            style={[styles.segment, index === active && styles.highlight]}>
                            <Text style={styles.time}>{formatRecordingTime(item.start, true)}
                                {item.speaker ? '　' + t('recordings.speaker', { number: item.speaker }) : ''}</Text>
                            <Text style={[styles.body, { fontSize: font.chatBody, lineHeight: font.chatLineHeight }]}>{item.text}</Text>
                        </Pressable>
                    )} />
            ) : selected === 'transcript' && transcript !== undefined ? (
                <ImportedTranscript text={transcript} currentTime={currentTime} playFrom={playFrom} />
            ) : (
                <ScrollView contentContainerStyle={styles.empty}>
                    {processing && <Steps notes={notes} />}
                    {!busy && !!message && <Text style={styles.notice} accessibilityLiveRegion="polite">{message}</Text>}
                    {!busy && phase !== 'transcriptOnly' && (
                        <>
                            {phase !== 'readFailed' && phase !== 'needSettings' && (
                                <>
                                    {notes.upload && <Text style={styles.notice}>{t('recordings.uploadNotice')}</Text>}
                                    <Text style={styles.notice}>{t('recordings.feeNotice')}</Text>
                                </>
                            )}
                            <Pressable accessibilityRole="button" accessibilityLabel={label} style={styles.button}
                                onPress={() => {
                                    if (phase === 'needSettings') navigation.navigate('RecordingSettings');
                                    else run(phase === 'readFailed' ? 'open' : phase === 'uncertain' ? 'restart' : 'start');
                                }}>
                                <Text style={styles.buttonText}>{label}</Text>
                            </Pressable>
                        </>
                    )}
                </ScrollView>
            ))}
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    page: { flex: 1 },
    tabs: { flexDirection: 'row', marginHorizontal: 16, marginVertical: 8, padding: 3, backgroundColor: colors.surface, borderRadius: 26 },
    tab: { flex: 1, minHeight: 44, justifyContent: 'center', borderRadius: 22 },
    selected: { backgroundColor: colors.inputBg },
    label: { textAlign: 'center', fontSize: 15, color: colors.textSecondary },
    active: { fontWeight: '600', color: colors.text },
    waveform: { flexGrow: 1 },
    list: { paddingHorizontal: 12 },
    segment: { padding: 12, borderRadius: 12, gap: 4 },
    highlight: { backgroundColor: colors.primaryLight },
    time: { fontSize: 13, fontVariant: ['tabular-nums'], color: colors.primaryDark },
    body: { color: colors.text },
    summary: { paddingHorizontal: 20, paddingBottom: 16 },
    empty: { flexGrow: 1, justifyContent: 'center', alignItems: 'center', gap: 12, paddingHorizontal: 26 },
    steps: { alignSelf: 'stretch', gap: 14, paddingHorizontal: 14 },
    step: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
    mark: { width: 22, textAlign: 'center', fontSize: 17, lineHeight: 24, color: colors.primaryDark },
    markDone: { fontWeight: '700' },
    stepText: { flex: 1, gap: 2 },
    stepTitle: { fontSize: 16, lineHeight: 24, color: colors.text },
    pending: { color: colors.textSecondary },
    notice: { textAlign: 'center', fontSize: 14, lineHeight: 21, color: colors.textSecondary },
    button: { minHeight: 46, justifyContent: 'center', backgroundColor: colors.primaryDark, paddingHorizontal: 26, borderRadius: 24 },
    buttonText: { color: colors.onPrimary, fontSize: 16, fontWeight: '600' },
}));
