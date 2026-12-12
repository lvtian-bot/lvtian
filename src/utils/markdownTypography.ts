import type { FontSizeMetrics } from './fontSize';
import { darkColors, type AppColors } from './theme';

export const markdownSpacing = { paragraph: 10, headingTop: 16, headingBottom: 8, listItem: 4 };

export function markdownHeadings(body: number, colors: AppColors) {
    const heading = (size: number, color = colors.text) => {
        const fontSize = Math.round(size * body / 16);
        return {
            fontSize, color, fontWeight: '700', lineHeight: Math.ceil(fontSize * 1.3),
            marginTop: markdownSpacing.headingTop, marginBottom: markdownSpacing.headingBottom,
        };
    };
    return {
        h1: heading(26), h2: heading(22), h3: heading(19),
        h4: heading(16), h5: heading(14), h6: heading(14, colors.textSecondary),
    };
}

export function markdownAppearance(metrics: FontSizeMetrics, colors: AppColors) {
    return {
        theme: colors === darkColors ? 'dark' as const : 'light' as const,
        fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight, codeSize: metrics.chatCode,
    };
}

export type MarkdownAppearance = ReturnType<typeof markdownAppearance>;
