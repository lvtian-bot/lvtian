export const TEXT_PREVIEW_LIMIT = 5 * 1024 * 1024;
const textExtensions = new Set(['md', 'markdown', 'txt', 'json', 'js', 'ts', 'html', 'css', 'yaml', 'yml', 'sh', 'log', 'xml', 'csv']);
export function isTextPreviewName(name: string): boolean {
    const dot = name.lastIndexOf('.');
    return dot >= 0 && textExtensions.has(name.slice(dot + 1).toLowerCase());
}

export function previewMode(item: { name: string; size: number }): 'text' | 'oversized' | 'unsupported' {
    if (!isTextPreviewName(item.name)) return 'unsupported';
    return item.size <= TEXT_PREVIEW_LIMIT ? 'text' : 'oversized';
}
