import { createInstance } from 'i18next';

export type BackgroundRecoveryNotice = {
    state: 'settled_without_report' | 'unconfirmed';
    jobId?: string;
};

const resources = {
    zh: { translation: {
        settled_without_report: '后台作业{{jobIdSuffix}}：作业已结束，未找到汇报。',
        unconfirmed: '后台作业{{jobIdSuffix}}：服务已重启，作业结果未确认。',
    } },
    en: { translation: {
        settled_without_report: 'Background job{{jobIdSuffix}}: The job ended, but no report was found.',
        unconfirmed: 'Background job{{jobIdSuffix}}: The service restarted, and the job outcome could not be confirmed.',
    } },
};
const i18n = createInstance();
await i18n.init({ resources, fallbackLng: 'zh', initAsync: false });

export function backgroundRecoveryText(notice: BackgroundRecoveryNotice, language: 'zh' | 'en' = 'zh'): string {
    const jobIdSuffix = typeof notice.jobId === 'string' && /^[\w-]{1,128}$/.test(notice.jobId)
        ? ` \`${notice.jobId}\`` : '';
    return i18n.getFixedT(language)(notice.state, { jobIdSuffix });
}
