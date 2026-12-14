import { createInstance } from 'i18next';

import type { BackgroundRecoveryNotice } from './protocol.js';
export type { BackgroundRecoveryNotice } from './protocol.js';

const resources = {
    zh: { translation: {
        settled_without_report: '后台作业{{jobIdSuffix}}：作业已结束，未找到汇报。',
        unconfirmed: '后台作业{{jobIdSuffix}}：服务已重启，作业结果未确认。',
        report_paused: '⚠️ 后台任务「{{title}}」的结果汇报失败，已保留原始执行记录，请查看任务详情。',
    } },
    en: { translation: {
        settled_without_report: 'Background job{{jobIdSuffix}}: The job ended, but no report was found.',
        unconfirmed: 'Background job{{jobIdSuffix}}: The service restarted, and the job outcome could not be confirmed.',
        report_paused: '⚠️ The report for background task “{{title}}” failed. The original run record is retained. See task details.',
    } },
};
const i18n = createInstance();
await i18n.init({ resources, fallbackLng: 'zh', initAsync: false });

export function reportPausedText(title: string, language: 'zh' | 'en' = 'zh'): string {
    return i18n.getFixedT(language)('report_paused', { title: title.replace(/\s+/g, ' ').replace(/[\\`*_{}[\]()<>~|]/g, '\\$&') });
}

export function backgroundRecoveryText(notice: BackgroundRecoveryNotice, language: 'zh' | 'en' = 'zh'): string {
    const jobIdSuffix = typeof notice.jobId === 'string' && /^[\w-]{1,128}$/.test(notice.jobId)
        ? ` \`${notice.jobId}\`` : '';
    return i18n.getFixedT(language)(notice.state, { jobIdSuffix });
}
