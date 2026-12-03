import type { GoogleWorkspaceProduct } from './googleWorkspaceConfig.js';

export const GOOGLE_WORKSPACE_TOOLS = {
    gmail: {
        label: 'Gmail',
        endpoint: 'https://gmailmcp.googleapis.com/mcp/v1',
        read: ['search_threads', 'get_thread', 'get_message', 'list_drafts', 'get_draft'],
        write: ['update_message_labels', 'trash_message', 'untrash_message', 'create_draft', 'update_draft'],
    },
    calendar: {
        label: 'Google Calendar',
        endpoint: 'https://calendarmcp.googleapis.com/mcp/v1',
        read: ['list_calendars', 'list_events', 'search_events', 'get_event', 'suggest_time'],
        write: ['create_event', 'update_event', 'delete_event'],
    },
    tasks: {
        label: 'Google Tasks',
        endpoint: 'https://tasksmcp.googleapis.com/mcp/v1',
        read: ['list_task_lists', 'list_tasks', 'get_task'],
        write: ['create_task', 'update_task', 'complete_task', 'uncomplete_task', 'delete_task', 'undelete_task'],
    },
    drive: {
        label: 'Google Drive',
        endpoint: 'https://drivemcp.googleapis.com/mcp/v1',
        read: ['search_files', 'list_recent_files', 'get_file_metadata', 'read_file_content', 'download_file_content',
            'get_file_permissions', 'list_file_revisions', 'list_shared_drives', 'get_shared_drive_metadata'],
        write: ['create_file', 'trash_file'],
    },
} as const satisfies Record<GoogleWorkspaceProduct, {
    label: string; endpoint: string; read: readonly string[]; write: readonly string[];
}>;

export type WorkspaceToolProduct = keyof typeof GOOGLE_WORKSPACE_TOOLS;
export const MAX_WORKSPACE_ARGUMENT_BYTES = 12_000;

export function isWorkspaceToolProduct(value: unknown): value is WorkspaceToolProduct {
    return typeof value === 'string' && Object.hasOwn(GOOGLE_WORKSPACE_TOOLS, value);
}

export function workspaceRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const calendarEventFields = [
    'summary', 'description', 'location', 'startTime', 'endTime', 'allDay', 'timeZone', 'overrideReminders',
    'addGoogleMeetUrl', 'googleMeetUrl', 'visibility', 'colorId', 'guestPermissions', 'availability', 'useDefaultReminders',
];

// Only documented MCP fields (not REST fields or alternate proto JSON spellings) can reach a calendar write.
const calendarWriteFields: Record<(typeof GOOGLE_WORKSPACE_TOOLS.calendar.write)[number], ReadonlySet<string>> = {
    create_event: new Set(['calendarId', 'notificationLevel', ...calendarEventFields, 'attendeeEmails', 'attendees',
        'recurrenceData', 'attachments', 'eventType', 'workingLocationProperties']),
    update_event: new Set(['calendarId', 'notificationLevel', 'eventId', ...calendarEventFields, 'addedAttendeeEmails',
        'addedAttendees', 'removedAttendeeEmails', 'addedAttachments', 'removedAttachmentFileUrls']),
    delete_event: new Set(['calendarId', 'notificationLevel', 'eventId']),
};

export function normalizeWorkspaceArguments(product: WorkspaceToolProduct, name: string, args: Record<string, unknown>) {
    // Google replaces all existing attachments on an update, including when the field is omitted.
    if (product === 'gmail' && name === 'update_draft' && !Array.isArray(args.attachments)) return;
    if (product !== 'calendar') return args;
    const tool = GOOGLE_WORKSPACE_TOOLS.calendar.write.find(tool => tool === name);
    if (!tool) return args;
    if (Object.keys(args).some(field => !calendarWriteFields[tool].has(field))) return;
    return { ...args, notificationLevel: 'NONE' };
}
