import type { TFunction } from 'i18next';

export function localDayKey(timestamp: number): string | null {
    const date = new Date(timestamp);
    return Number.isFinite(date.getTime())
        ? `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}` : null;
}

export function startsChatDay(timestamp: number, previous?: number): boolean {
    const day = localDayKey(timestamp);
    return day !== null && (previous === undefined || day !== localDayKey(previous));
}

export function formatChatDate(timestamp: number, now: number, locale: string, t: TFunction): string {
    const day = localDayKey(timestamp);
    if (!day) return '';
    if (day === localDayKey(now)) return t('assistant.dateToday');
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    if (day === localDayKey(yesterday.getTime())) return t('assistant.dateYesterday');
    return new Date(timestamp).toLocaleDateString(locale, {
        ...(new Date(timestamp).getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' as const } : {}),
        month: 'long', day: 'numeric',
    });
}

export function formatChatTime(timestamp: number, locale?: string): string {
    return localDayKey(timestamp) === null ? '' : new Date(timestamp).toLocaleTimeString(locale, {
        hour: '2-digit', minute: '2-digit', hour12: false,
    });
}

const CHAT_TIME_GAP_MS = 5 * 60 * 1000;

/** 使用消息在时间线上的时刻，任务完成或重新排版时不移动分隔。 */
export function formatChatSeparator(timestamp: number, previous: number | undefined, now: number, locale: string, t: TFunction): string {
    if (!startsChatDay(timestamp, previous) && previous !== undefined && timestamp - previous < CHAT_TIME_GAP_MS) return '';
    const time = formatChatTime(timestamp, locale);
    if (!time || localDayKey(timestamp) === localDayKey(now)) return time;
    return `${formatChatDate(timestamp, now, locale, t)} ${time}`;
}

export function isPlainChatText(text: string): boolean {
    // Conservatively retain the Markdown renderer for indented code and
    // named/numeric entities, even when no other formatting markers occur.
    return !/[`*_[\]<>~|\\]|&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]+);|^(?: {4}| {0,3}\t)|^\s*(?:#{1,6}\s|[-+]\s|\d+[.)]\s|[-=]{3,}\s*$)/im.test(text);
}
