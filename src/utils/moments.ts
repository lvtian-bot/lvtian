import type { TFunction } from 'i18next';

export interface Moment {
    id: string;
    filePath?: string;
    title: string;
    sourceUrl?: string;
    clippedAt: number;
    summary: string;
    revision: string;
    rating?: number;
}

export type RatingDirection = 'up' | 'down';
export type MomentUploadStatus = 'uploaded' | 'upload_failed';
export type MomentRatingStatus = MomentUploadStatus | 'saved';
export type MomentDeleteStatus = 'deleted' | 'delete_failed';

export interface MomentsPage {
    items: Moment[];
    nextCursor: string | null;
    canEditSummary: boolean;
}

export const MOMENT_TIME_TICK_MS = 60_000;

export function isMoment(value: unknown): value is Moment {
    if (!value || typeof value !== 'object') return false;
    const item = value as Record<string, unknown>;
    return typeof item.id === 'string'
        && typeof item.title === 'string'
        && typeof item.summary === 'string'
        && typeof item.clippedAt === 'number' && Number.isFinite(item.clippedAt)
        && (item.sourceUrl === undefined || (typeof item.sourceUrl === 'string' && /^https?:\/\//i.test(item.sourceUrl)))
        && (item.filePath === undefined || (typeof item.filePath === 'string' && item.filePath.length > 0))
        && (item.rating === undefined || (typeof item.rating === 'number' && Number.isFinite(item.rating)))
        && typeof item.revision === 'string';
}

export function isMomentsPage(data: unknown): data is MomentsPage {
    if (!data || typeof data !== 'object') return false;
    const page = data as Record<string, unknown>;
    return Array.isArray(page.items) && page.items.every(isMoment)
        && (page.nextCursor === null || typeof page.nextCursor === 'string')
        && typeof page.canEditSummary === 'boolean';
}

export function decodeMomentRewriteResult(data: unknown, id: string): {
    item: Moment;
    status: MomentUploadStatus;
} | null {
    if (!data || typeof data !== 'object') return null;
    const result = data as Record<string, unknown>;
    if (!isMoment(result.item) || result.item.id !== id) return null;
    if (result.status !== 'uploaded' && result.status !== 'upload_failed') return null;
    return { item: result.item, status: result.status };
}

export function decodeMomentRatingResult(data: unknown, id: string): {
    item: Moment;
    status: MomentRatingStatus;
} | null {
    if (!data || typeof data !== 'object') return null;
    const result = data as Record<string, unknown>;
    if (!isMoment(result.item) || result.item.id !== id || result.item.rating === undefined) return null;
    if (result.status !== 'uploaded' && result.status !== 'upload_failed' && result.status !== 'saved') return null;
    return { item: result.item, status: result.status };
}

export function decodeMomentDeleteResult(data: unknown): MomentDeleteStatus | null {
    if (!data || typeof data !== 'object') return null;
    const result = data as Record<string, unknown>;
    if (result.status !== 'deleted' && result.status !== 'delete_failed') return null;
    return result.status;
}

export function splitMomentSummary(summary: string, fallbackTitle = ''): { title: string; body: string } {
    // 沿用 Telegram 的 Markdown 标题处理方式：取摘要首个非空行并去掉开头标题标记，空时回退到归档文件名。
    const text = summary.trim();
    const lineEnd = text.indexOf('\n');
    const heading = lineEnd === -1 ? text : text.slice(0, lineEnd);
    const title = heading.trim().replace(/^#{1,6}\s+/, '');
    return {
        title: title || fallbackTitle,
        body: lineEnd === -1 ? '' : text.slice(lineEnd + 1).trim(),
    };
}

export function formatMomentClippedTime(clippedAt: number, now: number, t: TFunction): string {
    const minutes = Math.floor((now - clippedAt) / MOMENT_TIME_TICK_MS);
    if (minutes < 1) return t('moments.justNow');
    if (minutes < 60) return t('moments.minutesAgo', { count: minutes });
    if (minutes < 1440) return t('moments.hoursAgo', { count: Math.floor(minutes / 60) });
    return t('moments.daysAgo', { count: Math.floor(minutes / 1440) });
}

export function mergeMomentsFirstPage(previous: MomentsPage | undefined, next: MomentsPage): MomentsPage {
    if (!previous || !next.nextCursor) return next;
    const boundary = previous.items.findIndex(item => item.id === next.items.at(-1)?.id);
    if (boundary < 0 || boundary === previous.items.length - 1) return next;
    const ids = new Set(next.items.map(item => item.id));
    const tail = previous.items.slice(boundary + 1).filter(item => !ids.has(item.id));
    return { ...next, items: [...next.items, ...tail], nextCursor: previous.nextCursor };
}

export function mergeMomentsNextPage(previous: MomentsPage | undefined, next: MomentsPage): MomentsPage {
    if (!previous) return next;
    const ids = new Set(previous.items.map(item => item.id));
    return { ...next, items: [...previous.items, ...next.items.filter(item => !ids.has(item.id))] };
}

export function updateMomentInPage(page: MomentsPage, id: string, replacement?: Moment): MomentsPage {
    return {
        ...page,
        items: replacement
            ? page.items.map(card => card.id === id ? replacement : card)
            : page.items.filter(card => card.id !== id),
    };
}
