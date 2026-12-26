import type { TFunction } from 'i18next';
import type { ApprovalRequest } from '../types/assistantProtocol';

export type ApprovalIconKind = 'calendar' | 'mail' | 'tasks' | 'drive' | 'terminal' | 'file' | 'web' | 'default';

export interface ApprovalDetailField {
    label: string;
    value: string;
}

export interface ApprovalPresentation {
    icon: ApprovalIconKind;
    title: string;
    description: string;
    fields: ApprovalDetailField[];
    approveLabel: string;
    rejectLabel: string;
}

const GOOGLE_PREFIX_RE = /^(Google Calendar|Gmail|Google Tasks|Google Drive)\s*·\s*Google(?:\r?\n|$)/i;
const GOOGLE_TOOL_RE = /^google_(calendar|gmail|tasks|drive):([a-z0-9_]+)$/i;
const MAX_FIELDS = 5;

type GoogleProduct = 'calendar' | 'gmail' | 'tasks' | 'drive';

const GOOGLE_PREFIX_TO_PRODUCT: Record<string, GoogleProduct> = {
    'google calendar': 'calendar',
    gmail: 'gmail',
    'google tasks': 'tasks',
    'google drive': 'drive',
};

const PRODUCT_ICON: Record<GoogleProduct, ApprovalIconKind> = {
    calendar: 'calendar',
    gmail: 'mail',
    tasks: 'tasks',
    drive: 'drive',
};

interface ActionMeta {
    titleKey: string;
    approveKey?: string;
    rejectKey?: string;
}

const GOOGLE_ACTION_META: Record<GoogleProduct, Record<string, ActionMeta>> = {
    calendar: {
        create_event: {
            titleKey: 'assistant.approvalTitle.calendarCreate',
            approveKey: 'assistant.approvalAction.create',
            rejectKey: 'assistant.approvalAction.notCreate',
        },
        update_event: {
            titleKey: 'assistant.approvalTitle.calendarUpdate',
            approveKey: 'assistant.approvalAction.update',
            rejectKey: 'assistant.approvalAction.notUpdate',
        },
        delete_event: {
            titleKey: 'assistant.approvalTitle.calendarDelete',
            approveKey: 'assistant.approvalAction.delete',
            rejectKey: 'assistant.approvalAction.notDelete',
        },
    },
    gmail: {
        create_draft: {
            titleKey: 'assistant.approvalTitle.gmailDraft',
            approveKey: 'assistant.approvalAction.save',
            rejectKey: 'assistant.approvalAction.notSave',
        },
        update_draft: {
            titleKey: 'assistant.approvalTitle.gmailDraft',
            approveKey: 'assistant.approvalAction.save',
            rejectKey: 'assistant.approvalAction.notSave',
        },
        trash_message: {
            titleKey: 'assistant.approvalTitle.gmailTrash',
            approveKey: 'assistant.approvalAction.trash',
            rejectKey: 'assistant.approvalAction.cancel',
        },
        untrash_message: {
            titleKey: 'assistant.approvalTitle.gmailUntrash',
            approveKey: 'assistant.approvalAction.restore',
            rejectKey: 'assistant.approvalAction.cancel',
        },
        update_message_labels: {
            titleKey: 'assistant.approvalTitle.gmailLabels',
            approveKey: 'assistant.approvalAction.update',
            rejectKey: 'assistant.approvalAction.notUpdate',
        },
    },
    tasks: {
        create_task: {
            titleKey: 'assistant.approvalTitle.tasksCreate',
            approveKey: 'assistant.approvalAction.add',
            rejectKey: 'assistant.approvalAction.notAdd',
        },
        update_task: {
            titleKey: 'assistant.approvalTitle.tasksUpdate',
            approveKey: 'assistant.approvalAction.update',
            rejectKey: 'assistant.approvalAction.notUpdate',
        },
        complete_task: {
            titleKey: 'assistant.approvalTitle.tasksComplete',
            approveKey: 'assistant.approvalAction.complete',
            rejectKey: 'assistant.approvalAction.cancel',
        },
        delete_task: {
            titleKey: 'assistant.approvalTitle.tasksDelete',
            approveKey: 'assistant.approvalAction.delete',
            rejectKey: 'assistant.approvalAction.notDelete',
        },
    },
    drive: {
        create_file: {
            titleKey: 'assistant.approvalTitle.driveCreate',
            approveKey: 'assistant.approvalAction.create',
            rejectKey: 'assistant.approvalAction.notCreate',
        },
        trash_file: {
            titleKey: 'assistant.approvalTitle.driveTrash',
            approveKey: 'assistant.approvalAction.trash',
            rejectKey: 'assistant.approvalAction.cancel',
        },
    },
};

const PRODUCT_DEFAULT_TITLE: Record<GoogleProduct, string> = {
    calendar: 'assistant.approvalTitle.calendarDefault',
    gmail: 'assistant.approvalTitle.gmailDefault',
    tasks: 'assistant.approvalTitle.tasksDefault',
    drive: 'assistant.approvalTitle.driveDefault',
};

function readNonEmptyString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
}

function truncateText(text: string, maxLength: number): string {
    const normalized = text.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, maxLength - 1)}…`;
}

interface ParsedDateTime {
    date: string;
    hm: string;
    tz?: string;
}

function normalizeOffset(raw: string | undefined): string | undefined {
    if (!raw) return undefined;
    if (raw.toUpperCase() === 'Z') return 'UTC';
    if (/^[+-]\d{4}$/.test(raw)) return `${raw.slice(0, 3)}:${raw.slice(3)}`;
    return raw;
}

function parseIsoDateTime(value: string, fallbackTimeZone?: string): ParsedDateTime | undefined {
    const match = value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2}|[+-]\d{4})?$/i);
    if (!match) return undefined;
    return {
        date: match[1],
        hm: match[2],
        tz: normalizeOffset(match[3]) ?? fallbackTimeZone,
    };
}

function formatParsedDateTime(parsed: ParsedDateTime): string {
    return parsed.tz ? `${parsed.date} ${parsed.hm} (${parsed.tz})` : `${parsed.date} ${parsed.hm}`;
}

function formatDateTime(value: string, fallbackTimeZone?: string): string {
    const parsed = parseIsoDateTime(value, fallbackTimeZone);
    if (parsed) return formatParsedDateTime(parsed);
    return fallbackTimeZone ? `${value} (${fallbackTimeZone})` : value;
}

function formatTimeRange(startRaw: unknown, endRaw: unknown, timeZoneRaw?: unknown): string | undefined {
    const start = readNonEmptyString(startRaw);
    const end = readNonEmptyString(endRaw);
    const fallbackTz = readNonEmptyString(timeZoneRaw);
    if (!start && !end) return undefined;
    if (start && end) {
        const parsedStart = parseIsoDateTime(start, fallbackTz);
        const parsedEnd = parseIsoDateTime(end, fallbackTz);
        if (parsedStart && parsedEnd && parsedStart.date === parsedEnd.date && parsedStart.tz === parsedEnd.tz) {
            const suffix = parsedStart.tz ? ` (${parsedStart.tz})` : '';
            return `${parsedStart.date} ${parsedStart.hm} - ${parsedEnd.hm}${suffix}`;
        }
        return `${formatDateTime(start, fallbackTz)} - ${formatDateTime(end, fallbackTz)}`;
    }
    return formatDateTime((start ?? end)!, fallbackTz);
}

function extractAttendeeEmails(params: Record<string, unknown>): string | undefined {
    const emails: string[] = [];
    const seen = new Set<string>();
    const addEmail = (candidate: unknown) => {
        const email = readNonEmptyString(candidate);
        if (email && !seen.has(email)) {
            seen.add(email);
            emails.push(email);
        }
    };

    for (const key of ['attendeeEmails', 'addedAttendeeEmails']) {
        const list = params[key];
        if (Array.isArray(list)) {
            for (const item of list) addEmail(item);
        }
    }
    for (const key of ['attendees', 'addedAttendees']) {
        const list = params[key];
        if (Array.isArray(list)) {
            for (const item of list) {
                if (typeof item === 'string') {
                    addEmail(item);
                } else if (item && typeof item === 'object' && 'email' in item) {
                    addEmail((item as { email?: unknown }).email);
                }
            }
        }
    }
    return emails.length ? emails.join(', ') : undefined;
}

function extractStringList(value: unknown): string | undefined {
    if (typeof value === 'string') return readNonEmptyString(value);
    if (Array.isArray(value)) {
        const items = value
            .map((entry) => readNonEmptyString(entry))
            .filter((entry): entry is string => Boolean(entry));
        return items.length ? items.join(', ') : undefined;
    }
    return undefined;
}

function pushField(fields: ApprovalDetailField[], label: string, value: string | undefined): void {
    if (!value || fields.length >= MAX_FIELDS) return;
    fields.push({ label, value });
}

function extractGoogleFields(
    product: GoogleProduct,
    params: Record<string, unknown> | undefined,
    t: TFunction,
): ApprovalDetailField[] {
    if (!params) return [];
    const fields: ApprovalDetailField[] = [];

    if (product === 'calendar') {
        pushField(fields, t('assistant.approvalField.title', '标题'), readNonEmptyString(params.summary));
        pushField(
            fields,
            t('assistant.approvalField.time', '时间'),
            formatTimeRange(params.startTime, params.endTime, params.timeZone),
        );
        const calendarId = readNonEmptyString(params.calendarId);
        if (calendarId) {
            pushField(
                fields,
                t('assistant.approvalField.calendar', '日历'),
                calendarId === 'primary' ? t('assistant.approvalField.primaryCalendar', '主日历') : calendarId,
            );
        }
        pushField(fields, t('assistant.approvalField.location', '地点'), readNonEmptyString(params.location));
        pushField(fields, t('assistant.approvalField.attendees', '参与人'), extractAttendeeEmails(params));
        const notificationLevel = readNonEmptyString(params.notificationLevel);
        if (notificationLevel && notificationLevel.toUpperCase() !== 'NONE') {
            pushField(fields, t('assistant.approvalField.notifyGuests', '通知受邀人'), notificationLevel);
        }
        return fields;
    }

    if (product === 'gmail') {
        pushField(fields, t('assistant.approvalField.to', '收件人'), extractStringList(params.to));
        pushField(fields, t('assistant.approvalField.subject', '主题'), readNonEmptyString(params.subject));
        pushField(fields, t('assistant.approvalField.query', '搜索'), readNonEmptyString(params.query));
        const body = readNonEmptyString(params.body);
        if (body) {
            pushField(fields, t('assistant.approvalField.body', '内容'), truncateText(body, 60));
        }
        return fields;
    }

    if (product === 'tasks') {
        pushField(fields, t('assistant.approvalField.task', '待办'), readNonEmptyString(params.title));
        const due = readNonEmptyString(params.due);
        if (due) {
            pushField(fields, t('assistant.approvalField.due', '截止'), formatDateTime(due));
        }
        const notes = readNonEmptyString(params.notes);
        if (notes) {
            pushField(fields, t('assistant.approvalField.notes', '备注'), truncateText(notes, 60));
        }
        return fields;
    }

    // drive
    const fileName = readNonEmptyString(params.title) ?? readNonEmptyString(params.name);
    pushField(fields, t('assistant.approvalField.file', '文件'), fileName);
    pushField(fields, t('assistant.approvalField.query', '搜索'), readNonEmptyString(params.query));
    return fields;
}

function extractLocalFields(
    params: Record<string, unknown> | undefined,
    t: TFunction,
): ApprovalDetailField[] {
    if (!params) return [];
    const fields: ApprovalDetailField[] = [];
    const command = readNonEmptyString(params.command) ?? readNonEmptyString(params.cmd);
    if (command) {
        pushField(fields, t('assistant.approvalField.command', '命令'), truncateText(command, 120));
    }
    const filePath =
        readNonEmptyString(params.path)
        ?? readNonEmptyString(params.file_path)
        ?? readNonEmptyString(params.filePath);
    if (filePath) {
        pushField(fields, t('assistant.approvalField.path', '路径'), filePath);
    }
    return fields;
}

function classifyLocalTool(toolName: string): { icon: ApprovalIconKind; meta: ActionMeta } {
    const lower = toolName.toLowerCase();
    if (/(?:bash|shell|exec|command|terminal)/.test(lower)) {
        return {
            icon: 'terminal',
            meta: { titleKey: 'assistant.approvalTitle.terminal' },
        };
    }
    if (/(?:delete|remove|\brm\b|unlink)/.test(lower)) {
        return {
            icon: 'file',
            meta: {
                titleKey: 'assistant.approvalTitle.fileDelete',
                approveKey: 'assistant.approvalAction.delete',
                rejectKey: 'assistant.approvalAction.notDelete',
            },
        };
    }
    if (/(?:write|edit|patch|create_file|save_file|replace)/.test(lower)) {
        return {
            icon: 'file',
            meta: { titleKey: 'assistant.approvalTitle.fileWrite' },
        };
    }
    if (/(?:read|cat|open_file|view_file|file)/.test(lower)) {
        return {
            icon: 'file',
            meta: { titleKey: 'assistant.approvalTitle.fileRead' },
        };
    }
    if (/(?:web|fetch|http|browser|url)/.test(lower)) {
        return {
            icon: 'web',
            meta: { titleKey: 'assistant.approvalTitle.web' },
        };
    }
    return {
        icon: 'default',
        meta: { titleKey: 'assistant.approvalTitle.default' },
    };
}

function resolveDefaultButtons(hasChoices: boolean, t: TFunction): { approveLabel: string; rejectLabel: string } {
    return {
        approveLabel: hasChoices
            ? t('assistant.approveOnce', '允许本次')
            : t('assistant.approve', '允许'),
        rejectLabel: t('assistant.reject', '拒绝'),
    };
}

export function buildApprovalPresentation(approval: ApprovalRequest, t: TFunction): ApprovalPresentation {
    const hasChoices = Boolean(approval.choices?.length);
    const defaults = resolveDefaultButtons(hasChoices, t);
    const rawPrompt = approval.prompt ?? '';
    const prefixMatch = rawPrompt.match(GOOGLE_PREFIX_RE);
    const description = prefixMatch ? rawPrompt.slice(prefixMatch[0].length).trim() : rawPrompt.trim();

    const toolName = readNonEmptyString(approval.toolName);
    const googleMatch = toolName?.match(GOOGLE_TOOL_RE);
    if (googleMatch) {
        const product = googleMatch[1].toLowerCase() as GoogleProduct;
        const op = googleMatch[2].toLowerCase();
        const actionMeta = GOOGLE_ACTION_META[product][op];
        const titleKey = actionMeta?.titleKey ?? PRODUCT_DEFAULT_TITLE[product];
        return {
            icon: PRODUCT_ICON[product],
            title: t(titleKey, t('assistant.approvalTitle.default', '允许继续这项操作？')),
            description,
            fields: extractGoogleFields(product, approval.params, t),
            approveLabel: actionMeta?.approveKey ? t(actionMeta.approveKey) : defaults.approveLabel,
            rejectLabel: actionMeta?.rejectKey ? t(actionMeta.rejectKey) : defaults.rejectLabel,
        };
    }

    if (prefixMatch) {
        const product = GOOGLE_PREFIX_TO_PRODUCT[prefixMatch[1].toLowerCase()];
        if (product) {
            return {
                icon: PRODUCT_ICON[product],
                title: t(PRODUCT_DEFAULT_TITLE[product], t('assistant.approvalTitle.default', '允许继续这项操作？')),
                description,
                fields: extractGoogleFields(product, approval.params, t),
                approveLabel: defaults.approveLabel,
                rejectLabel: defaults.rejectLabel,
            };
        }
    }

    if (toolName) {
        const { icon, meta } = classifyLocalTool(toolName);
        return {
            icon,
            title: t(meta.titleKey, t('assistant.approvalTitle.default', '允许继续这项操作？')),
            description,
            fields: extractLocalFields(approval.params, t),
            approveLabel: meta.approveKey ? t(meta.approveKey) : defaults.approveLabel,
            rejectLabel: meta.rejectKey ? t(meta.rejectKey) : defaults.rejectLabel,
        };
    }

    return {
        icon: 'default',
        title: t('assistant.approvalTitle.default', '允许继续这项操作？'),
        description,
        fields: extractLocalFields(approval.params, t),
        approveLabel: defaults.approveLabel,
        rejectLabel: defaults.rejectLabel,
    };
}
