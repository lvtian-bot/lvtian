import i18n from '../src/i18n';
import type { ApprovalRequest } from '../src/types/assistantProtocol';
import { buildApprovalPresentation } from '../src/utils/approvalPresentation';

describe('buildApprovalPresentation 审批展示模型', () => {
    const defaultLanguage = i18n.language;

    beforeEach(async () => {
        await i18n.changeLanguage('zh');
    });

    afterEach(async () => {
        await i18n.changeLanguage(defaultLanguage);
    });

    it('Google 日历更新操作展示中文标题、语义按钮和结构化字段，且屏蔽 eventId', () => {
        const approval: ApprovalRequest = {
            approvalId: 'apr-cal',
            toolName: 'google_calendar:update_event',
            prompt: 'Google Calendar · Google\n要把这条安排改名。',
            params: {
                eventId: 'ddtaaup2m7le0scb7cp1rse30g',
                calendarId: 'primary',
                summary: '新远汇报材料整理',
                startTime: '2026-12-26T14:00:00+08:00',
                endTime: '2026-12-26T15:30:00+08:00',
                location: '三楼会议室',
                attendees: [{ email: 'alice@example.com' }, { email: 'bob@example.com' }],
                notificationLevel: 'NONE',
            },
            status: 'pending',
        };

        const view = buildApprovalPresentation(approval, i18n.t.bind(i18n));
        expect(view.icon).toBe('calendar');
        expect(view.title).toBe('允许更新这条 Google 日历日程？');
        expect(view.description).toBe('要把这条安排改名。');
        expect(view.approveLabel).toBe('更新');
        expect(view.rejectLabel).toBe('不更新');
        expect(view.fields).toEqual([
            { label: '标题', value: '新远汇报材料整理' },
            { label: '时间', value: '2026-12-26 14:00 - 15:30 (+08:00)' },
            { label: '日历', value: '主日历' },
            { label: '地点', value: '三楼会议室' },
            { label: '参与人', value: 'alice@example.com, bob@example.com' },
        ]);
        expect(JSON.stringify(view.fields)).not.toContain('ddtaaup2m7le0scb7cp1rse30g');
        expect(JSON.stringify(view.fields)).not.toContain('NONE');
    });

    it('Gmail 草稿与删除操作屏蔽 draftId/messageId，仅展示用户关心的字段', () => {
        const draft = buildApprovalPresentation(
            {
                approvalId: 'apr-gmail-draft',
                toolName: 'google_gmail:create_draft',
                prompt: 'Gmail · Google\n保存草稿。',
                params: {
                    draftId: 'secret-draft-id',
                    to: ['team@example.com', 'boss@example.com'],
                    subject: '周报同步',
                    body: '本周进展顺利，\n   下周继续跟进项目。',
                },
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(draft.icon).toBe('mail');
        expect(draft.title).toBe('允许保存这封 Gmail 草稿？');
        expect(draft.description).toBe('保存草稿。');
        expect(draft.approveLabel).toBe('保存');
        expect(draft.rejectLabel).toBe('不保存');
        expect(draft.fields).toEqual([
            { label: '收件人', value: 'team@example.com, boss@example.com' },
            { label: '主题', value: '周报同步' },
            { label: '内容', value: '本周进展顺利， 下周继续跟进项目。' },
        ]);

        const trash = buildApprovalPresentation(
            {
                approvalId: 'apr-gmail-trash',
                toolName: 'google_gmail:trash_message',
                prompt: 'Gmail · Google\n移至回收站。',
                params: { messageId: 'msg-12345' },
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(trash.title).toBe('允许将这封邮件移至回收站？');
        expect(trash.approveLabel).toBe('移至回收站');
        expect(trash.rejectLabel).toBe('取消');
        expect(trash.fields).toEqual([]);
    });

    it('Google Tasks 与 Drive 屏蔽内部 ID，并支持旧服务端仅带 prompt 前缀', () => {
        const task = buildApprovalPresentation(
            {
                approvalId: 'apr-task',
                toolName: 'google_tasks:delete_task',
                prompt: 'Google Tasks · Google\n删除待办。',
                params: { taskId: 'task-999', taskListId: 'list-1', title: '交报销单', due: '2026-12-30T18:00:00Z' },
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(task.icon).toBe('tasks');
        expect(task.title).toBe('允许删除这条 Google 待办？');
        expect(task.approveLabel).toBe('删除');
        expect(task.rejectLabel).toBe('不删除');
        expect(task.fields).toEqual([
            { label: '待办', value: '交报销单' },
            { label: '截止', value: '2026-12-30 18:00 (UTC)' },
        ]);

        const driveLegacy = buildApprovalPresentation(
            {
                approvalId: 'apr-drive-legacy',
                prompt: 'Google Drive · Google\n允许访问这份文件。',
                params: { fileId: 'file-abc', name: '项目预算.xlsx' },
                choices: [{ id: 'ALLOW_TOOL_ALWAYS', label: '始终允许' }],
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(driveLegacy.icon).toBe('drive');
        expect(driveLegacy.title).toBe('允许访问 Google 云盘？');
        expect(driveLegacy.description).toBe('允许访问这份文件。');
        expect(driveLegacy.approveLabel).toBe('允许本次');
        expect(driveLegacy.rejectLabel).toBe('拒绝');
        expect(driveLegacy.fields).toEqual([{ label: '文件', value: '项目预算.xlsx' }]);
    });

    it('DSH 本机工具按关键词归类并提取命令/路径，无 toolName 时回退默认问句', () => {
        const bash = buildApprovalPresentation(
            {
                approvalId: 'apr-bash',
                toolName: 'bash',
                prompt: '需要执行脚本',
                params: { command: 'ls -la /tmp' },
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(bash.icon).toBe('terminal');
        expect(bash.title).toBe('允许执行这项系统命令？');
        expect(bash.fields).toEqual([{ label: '命令', value: 'ls -la /tmp' }]);

        const fileRead = buildApprovalPresentation(
            {
                approvalId: 'apr-read',
                toolName: 'read_file',
                prompt: '允许读取 notes.md',
                params: { path: 'workspace/notes.md' },
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(fileRead.icon).toBe('file');
        expect(fileRead.title).toBe('允许读取文件？');
        expect(fileRead.fields).toEqual([{ label: '路径', value: 'workspace/notes.md' }]);

        const fallback = buildApprovalPresentation(
            {
                approvalId: 'apr-generic',
                prompt: '请确认是否继续',
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(fallback.icon).toBe('default');
        expect(fallback.title).toBe('允许继续这项操作？');
        expect(fallback.approveLabel).toBe('允许');
        expect(fallback.rejectLabel).toBe('拒绝');
    });

    it('保留 UTC、显式偏移、独立 timeZone 与起止不同时区信息，避免误批错误时段', () => {
        const utc = buildApprovalPresentation(
            {
                approvalId: 'apr-cal-utc',
                toolName: 'google_calendar:create_event',
                prompt: 'Google Calendar · Google\n新建日程。',
                params: {
                    startTime: '2026-12-26T14:00:00Z',
                    endTime: '2026-12-26T15:00:00Z',
                },
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(utc.fields).toEqual([{ label: '时间', value: '2026-12-26 14:00 - 15:00 (UTC)' }]);

        const withTimeZone = buildApprovalPresentation(
            {
                approvalId: 'apr-cal-tz',
                toolName: 'google_calendar:create_event',
                prompt: 'Google Calendar · Google\n新建日程。',
                params: {
                    startTime: '2026-12-26T14:00:00',
                    endTime: '2026-12-26T15:00:00',
                    timeZone: 'Asia/Shanghai',
                },
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(withTimeZone.fields).toEqual([{ label: '时间', value: '2026-12-26 14:00 - 15:00 (Asia/Shanghai)' }]);

        const mixed = buildApprovalPresentation(
            {
                approvalId: 'apr-cal-mixed',
                toolName: 'google_calendar:update_event',
                prompt: 'Google Calendar · Google\n调整时段。',
                params: {
                    startTime: '2026-12-26T14:00:00Z',
                    endTime: '2026-12-26T23:00:00+08:00',
                },
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(mixed.fields).toEqual([
            { label: '时间', value: '2026-12-26 14:00 (UTC) - 2026-12-26 23:00 (+08:00)' },
        ]);

        const compactOffset = buildApprovalPresentation(
            {
                approvalId: 'apr-cal-compact-offset',
                toolName: 'google_calendar:create_event',
                prompt: 'Google Calendar · Google\n新建日程。',
                params: {
                    startTime: '2026-12-26T14:00:00+0800',
                },
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(compactOffset.fields).toEqual([{ label: '时间', value: '2026-12-26 14:00 (+08:00)' }]);
    });

    it('英文环境下输出对应英文标题、按钮和字段标签', async () => {
        await i18n.changeLanguage('en');
        const view = buildApprovalPresentation(
            {
                approvalId: 'apr-en-cal',
                toolName: 'google_calendar:update_event',
                prompt: 'Google Calendar · Google\nRename this event.',
                params: { calendarId: 'primary', summary: 'Q4 Review' },
                status: 'pending',
            },
            i18n.t.bind(i18n),
        );
        expect(view.title).toBe('Allow updating this Google Calendar event?');
        expect(view.approveLabel).toBe('Update');
        expect(view.rejectLabel).toBe("Don't update");
        expect(view.fields).toEqual([
            { label: 'Title', value: 'Q4 Review' },
            { label: 'Calendar', value: 'Primary calendar' },
        ]);
    });
});
