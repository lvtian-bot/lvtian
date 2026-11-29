import type { TFunction } from 'i18next';
import type { AssistantMessage } from '../types/assistantProtocol';

/** Display only; absent or unrecognized metadata leaves the stored message intact. */
export function getBackgroundRecoveryText(message: AssistantMessage, t: TFunction): string | undefined {
    const notice = message.backgroundRecovery;
    if (message.role !== 'assistant' || !notice
        || (notice.state !== 'settled_without_report' && notice.state !== 'unconfirmed')) return undefined;
    const jobIdSuffix = typeof notice.jobId === 'string' && /^[\w-]{1,128}$/.test(notice.jobId)
        ? ` \`${notice.jobId}\`` : '';
    return t(`chat.backgroundRecovery.${notice.state}`, { jobIdSuffix });
}
