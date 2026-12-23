import { splitQuickReplies } from './quickReplies.js';

export const SILENT_REPORT = '[LVTIAN_SILENT]';

/**
 * 判断一条模型回复是否为纯静默控制信号。
 * 只在整条正文（剥离可选的末行快捷回复标记后）精确等于 SILENT_REPORT 时返回 true，
 * 确保正文中引用或讨论该标记的正常对话不会被误吞。
 */
export function isSilentReplyText(raw: string): boolean {
    return splitQuickReplies(raw).text.trim() === SILENT_REPORT;
}

export const backgroundSilenceInstructions = [
    `当被后台事件唤醒（子智能体消息或结束通知、后台命令/脚本完成通知、定时任务汇报等），经判断已经汇报过、结果无异常且无需打扰用户时，只输出 ${SILENT_REPORT}，不附快捷回复。`,
    `切勿对用户的正常主动提问输出 ${SILENT_REPORT}。`,
].join('\n');
