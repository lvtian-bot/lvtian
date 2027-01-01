import type { TFunction } from 'i18next';

export interface Moment {
    id: string;
    filePath: string;
    fileKey: string;
    editable: boolean;
    canRewrite: boolean;
    title: string;
    sourceUrl?: string;
    clippedAt: number;
    summary: string;
    revision: string;
    rating?: number;
}

export type RatingDirection = 'up' | 'down';

export interface MomentsPage {
    items: Moment[];
    nextCursor: string | null;
    canEditClips: boolean;
    snapshot: string;
}

export function momentTarget({ id, revision, fileKey }: Moment) {
    return { id, revision, fileKey };
}

export function momentContentPath(id: string, fileKey: string) {
    return `/api/moments/content?id=${encodeURIComponent(id)}&fileKey=${encodeURIComponent(fileKey)}`;
}

export function isMomentChanged(error: unknown): boolean {
    const status = (error as { status?: number } | null)?.status;
    return status === 404 || status === 409;
}

export const MOMENT_TIME_TICK_MS = 60_000;

export function isMoment(value: unknown): value is Moment {
    if (!value || typeof value !== 'object') return false;
    const item = value as Record<string, unknown>;
    return typeof item.id === 'string' && /^(?:\d{4}Q[1-4]\/\d{8}\/)?(?!\.)[^/\\:]+\.md$/.test(item.id)
        && typeof item.title === 'string'
        && typeof item.summary === 'string'
        && typeof item.clippedAt === 'number' && Number.isFinite(item.clippedAt)
        && (item.sourceUrl === undefined || (typeof item.sourceUrl === 'string' && /^https?:\/\//i.test(item.sourceUrl)))
        && typeof item.filePath === 'string' && item.filePath.replaceAll('\\', '/').endsWith('/' + item.id)
        && typeof item.fileKey === 'string' && item.fileKey.length > 0
        && typeof item.editable === 'boolean' && typeof item.canRewrite === 'boolean'
        && (item.rating === undefined || (typeof item.rating === 'number' && Number.isFinite(item.rating)))
        && typeof item.revision === 'string';
}

export function isMomentsPage(data: unknown): data is MomentsPage {
    if (!data || typeof data !== 'object') return false;
    const page = data as Record<string, unknown>;
    return Array.isArray(page.items) && page.items.every(isMoment)
        && (page.nextCursor === null || typeof page.nextCursor === 'string')
        && typeof page.canEditClips === 'boolean' && typeof page.snapshot === 'string' && !!page.snapshot;
}

export function decodeMomentRewriteResult(data: unknown, id: string) {
    if (!data || typeof data !== 'object') return null;
    const result = data as Record<string, unknown>;
    if (!isMoment(result.item) || result.item.id !== id) return null;
    return result.status === 'saved' ? { item: result.item, status: result.status } : null;
}

export function decodeMomentRatingResult(data: unknown, id: string) {
    const result = decodeMomentRewriteResult(data, id);
    return result?.item.rating === undefined ? null : result;
}

export function decodeMomentDeleteResult(data: unknown) {
    return data && typeof data === 'object' && 'status' in data && data.status === 'deleted' ? 'deleted' : null;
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
    if (!previous || !next.nextCursor || previous.snapshot !== next.snapshot) return next;
    const boundary = previous.items.findIndex(item => item.id === next.items.at(-1)?.id);
    if (boundary < 0 || boundary === previous.items.length - 1) return next;
    const ids = new Set(next.items.map(item => item.id));
    const tail = previous.items.slice(boundary + 1).filter(item => !ids.has(item.id));
    return { ...next, items: [...next.items, ...tail], nextCursor: previous.nextCursor };
}

export function mergeMomentsNextPage(previous: MomentsPage | undefined, next: MomentsPage): MomentsPage {
    if (!previous) return next;
    const ids = new Set(previous.items.map(item => item.id));
    // 翻页仍以原首页的快照为准；文件移动后下次刷新不能拼接旧路径。
    return { ...next, snapshot: previous.snapshot, items: [...previous.items, ...next.items.filter(item => !ids.has(item.id))] };
}

export function updateMomentInPage(page: MomentsPage, id: string, replacement?: Moment): MomentsPage {
    return {
        ...page,
        items: replacement
            ? page.items.map(card => card.id === id ? replacement : card)
            : page.items.filter(card => card.id !== id),
    };
}
