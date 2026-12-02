import type { GoogleWorkspaceProduct } from './googleWorkspaceConfig.js';

export const GOOGLE_WORKSPACE_TOOLS = {
    gmail: {
        label: 'Gmail',
        endpoint: 'https://gmailmcp.googleapis.com/mcp/v1',
        read: ['search_threads', 'get_thread', 'get_message'],
        write: ['update_message_labels', 'trash_message', 'untrash_message'],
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
} as const satisfies Partial<Record<GoogleWorkspaceProduct, {
    label: string; endpoint: string; read: readonly string[]; write: readonly string[];
}>>;

export type WorkspaceToolProduct = keyof typeof GOOGLE_WORKSPACE_TOOLS;
export const MAX_WORKSPACE_ARGUMENT_BYTES = 12_000;

export function isWorkspaceToolProduct(value: unknown): value is WorkspaceToolProduct {
    return typeof value === 'string' && Object.hasOwn(GOOGLE_WORKSPACE_TOOLS, value);
}

export function workspaceRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function normalizeWorkspaceArguments(product: WorkspaceToolProduct, name: string, args: Record<string, unknown>) {
    if (product !== 'calendar' || !GOOGLE_WORKSPACE_TOOLS.calendar.write.some(tool => tool === name)) return args;
    const collaboratorFields = [
        'attendees', 'addedAttendees', 'removedAttendeeEmails', 'guestPermissions', 'addGoogleMeetUrl', 'googleMeetUrl',
    ];
    if (collaboratorFields.some(field => Object.hasOwn(args, field))) return;
    return { ...args, notificationLevel: 'NONE' };
}
