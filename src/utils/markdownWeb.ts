import { colors, darkColors } from './theme';
import { markdownHeadings, markdownSpacing, type HeadingStyle, type MarkdownAppearance } from './markdownTypography';

// 预览和源码编辑共用根元素变量。只更新样式，不替换文档内容。
export function applyWebAppearance({ theme, fontSize, lineHeight, codeSize }: MarkdownAppearance, headingStyle?: HeadingStyle) {
    const palette = theme === 'dark' ? darkColors : colors;
    const style = document.documentElement.style;
    style.colorScheme = theme;
    for (const [key, color] of Object.entries({
        text: palette.text, muted: palette.textSecondary, link: palette.primaryDark, surface: palette.surface,
        border: palette.border, code: palette.code, block: palette.inputBg, danger: palette.dangerText,
    })) style.setProperty('--md-' + key, color);

    for (const [key, value] of Object.entries({ fontSize, lineHeight, codeSize, ...markdownSpacing })) {
        style.setProperty('--md-' + key, value + 'px');
    }
    for (const [key, heading] of Object.entries(markdownHeadings(fontSize, palette, headingStyle))) {
        style.setProperty('--md-' + key, heading.fontSize + 'px');
        style.setProperty('--md-' + key + '-line', heading.lineHeight + 'px');
    }
}
