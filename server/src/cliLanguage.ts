export type CliLanguage = 'zh' | 'en';

export function resolveCliLanguage(
    locale: string = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en',
): CliLanguage {
    return /^zh(?:$|[-_.@])/i.test(locale) ? 'zh' : 'en';
}
