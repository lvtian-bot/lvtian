import type { GoogleWorkspaceConnector } from './googleWorkspaceConnector.js';

// Only for deterministic non-model jobs. Verify Google policy and OAuth client
// purpose before deployment. Never register this as a model tool or REST fallback.
const EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const ZONE = 'Asia/Shanghai';
const SYNC_PROPERTY = 'wecomSyncKey';
const WRITE_FIELDS = 'id,etag,status,start,end,recurrence,recurringEventId,extendedProperties/private/wecomSyncKey';
const LIST_FIELDS = 'kind,nextPageToken,items(id,status,summary,start,recurringEventId,extendedProperties/private/wecomSyncKey)';
const KEY_FIELDS = 'kind,nextPageToken,items(id,status,extendedProperties/private/wecomSyncKey)';
const MAX_PAGES = 40;
const PAGE_SIZE = 250;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_WINDOW_MS = 736 * 86400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const EVENT_ID = /^[a-zA-Z0-9_-]{1,1024}$/;
const SYNC_KEY = /^[0-9a-f]{64}$/;
const ETAG = /^"[!#-~]{1,256}"$/;

type ErrorCode = 'invalid_input' | 'not_authorized' | 'unavailable' | 'read_incomplete'
    | 'cancelled' | 'not_found' | 'not_managed' | 'owner_mismatch' | 'ambiguous_key' | 'conflict'
    | 'write_rejected' | 'write_outcome_unknown';

export class CalendarSyncError extends Error {
    readonly code: ErrorCode;

    constructor(code: ErrorCode) {
        super(code);
        this.name = 'CalendarSyncError';
        this.code = code;
    }
}

export type CalendarSyncTime = { date: string } | { dateTime: string; timeZone: typeof ZONE };
type ReadTime = { date: string } | { dateTime: string; timeZone?: string };
export interface CalendarSyncDraft {
    summary: string;
    description: string;
    location?: string;
    start: CalendarSyncTime;
    end: CalendarSyncTime;
}
export interface CalendarSyncListEvent {
    id: string;
    status?: string;
    summary?: string;
    start: ReadTime;
    syncKey?: string;
    recurringEventId?: string;
}
export interface CalendarSyncEvent {
    id: string;
    start: ReadTime;
    end: ReadTime;
    recurrence?: string[];
    recurringEventId?: string;
}
interface ManagedEvent extends CalendarSyncEvent { etag: string; syncKey: string }
interface Access { token: string; signal: AbortSignal }
interface Options { timeoutMs?: number; now?: () => number }

function fail(code: ErrorCode): never { throw new CalendarSyncError(code); }
function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function allowed(record: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(record).every(key => keys.includes(key));
}
function isDay(value: unknown): value is string {
    if (typeof value !== 'string' || !DAY.test(value)) return false;
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function isInstant(value: unknown): value is string {
    return typeof value === 'string' && isDay(INSTANT.exec(value)?.[1]) && Number.isFinite(Date.parse(value));
}
function isId(value: unknown): value is string { return typeof value === 'string' && EVENT_ID.test(value); }
function isKey(value: unknown): value is string { return typeof value === 'string' && SYNC_KEY.test(value); }
function readTime(value: unknown, code: ErrorCode): ReadTime {
    const p = record(value);
    if (isDay(p?.date) && p?.dateTime == null) return { date: p.date };
    if (isInstant(p?.dateTime) && p?.date == null && (p.timeZone == null
        || (typeof p.timeZone === 'string' && /^[a-zA-Z0-9_+/-]{1,128}$/.test(p.timeZone)))) {
        return { dateTime: p.dateTime, ...(typeof p.timeZone === 'string' ? { timeZone: p.timeZone } : {}) };
    }
    return fail(code);
}
function draftTime(value: unknown): CalendarSyncTime {
    const p = record(value);
    if (p && allowed(p, ['date']) && isDay(p.date)) return { date: p.date };
    if (p && allowed(p, ['dateTime', 'timeZone']) && isInstant(p.dateTime) && p.timeZone === ZONE) {
        return { dateTime: p.dateTime, timeZone: ZONE };
    }
    return fail('invalid_input');
}
function draft(value: unknown): CalendarSyncDraft {
    const p = record(value);
    if (!p || !allowed(p, ['summary', 'description', 'location', 'start', 'end'])
        || typeof p.summary !== 'string' || !p.summary || p.summary.length > 1024
        || typeof p.description !== 'string' || p.description.length > 1024
        || (p.location !== undefined && (typeof p.location !== 'string' || p.location.length > 200))) fail('invalid_input');
    const start = draftTime(p.start), end = draftTime(p.end);
    if ('date' in start ? !('date' in end) || start.date >= end.date
        : !('dateTime' in end) || Date.parse(start.dateTime) > Date.parse(end.dateTime)) fail('invalid_input');
    return { summary: p.summary, description: p.description, ...(p.location !== undefined ? { location: p.location } : {}), start, end };
}
function rule(value: unknown): string[] | undefined {
    if (value === undefined) return;
    if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string'
        || !/^RRULE:[A-Z0-9,;=+:-]{1,1024}$/i.test(value[0])) fail('invalid_input');
    return [value[0]];
}
function syncKey(event: Record<string, unknown>): unknown {
    return record(record(event.extendedProperties)?.private)?.[SYNC_PROPERTY];
}
function publicEvent(row: ManagedEvent): CalendarSyncEvent {
    return { id: row.id, start: row.start, end: row.end, ...(row.recurrence ? { recurrence: row.recurrence } : {}),
        ...(row.recurringEventId ? { recurringEventId: row.recurringEventId } : {}) };
}
function eventRecord(value: unknown, id: string | undefined, code: ErrorCode): Record<string, unknown> {
    const row = record(value);
    if (!row || !isId(row.id) || (id !== undefined && row.id !== id)) fail(code);
    return row;
}
function decodeManaged(row: Record<string, unknown>, code: ErrorCode): ManagedEvent {
    const id = row.id, key = syncKey(row);
    if (!isId(id)) fail(code);
    if (!isKey(key)) fail(code === 'read_incomplete' ? 'not_managed' : code);
    if (typeof row.etag !== 'string' || !ETAG.test(row.etag)
        || (row.recurringEventId !== undefined && !isId(row.recurringEventId))) fail(code);
    const start = readTime(row.start, code), end = readTime(row.end, code);
    if (('date' in start) !== ('date' in end)) fail(code);
    const recurrence: unknown = row.recurrence;
    if (recurrence !== undefined && (!Array.isArray(recurrence) || recurrence.length > 64
        || !recurrence.every(r => typeof r === 'string' && r.length <= 1024))) fail(code);
    return { id, etag: row.etag, syncKey: key, start, end, ...(Array.isArray(recurrence) && recurrence.length ? { recurrence } : {}),
        ...(typeof row.recurringEventId === 'string' ? { recurringEventId: row.recurringEventId } : {}) };
}
function sameTime(actual: ReadTime, expected: CalendarSyncTime): boolean {
    return 'date' in expected ? 'date' in actual && actual.date === expected.date
        : 'dateTime' in actual && Date.parse(actual.dateTime) === Date.parse(expected.dateTime)
            && (actual.timeZone === undefined || actual.timeZone === expected.timeZone);
}
function sameRules(current: string[] | undefined, expected: string[] | undefined): boolean {
    return JSON.stringify(current ?? []) === JSON.stringify(expected ?? []);
}
function patchTime(value: CalendarSyncTime, old: ReadTime): Record<string, string | null> {
    if ('date' in value && 'dateTime' in old) return { ...value, dateTime: null, ...(old.timeZone ? { timeZone: null } : {}) };
    if ('dateTime' in value && 'date' in old) return { ...value, date: null };
    return value;
}

function abortable<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve().then(() => { signal.throwIfAborted(); return work(); }).then(resolve, reject)
            .finally(() => signal.removeEventListener('abort', abort));
    });
}
async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
    if (!response.body) throw new Error();
    const reader = response.body.getReader();
    let size = 0, body = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    try {
        for (;;) {
            const chunk = await abortable(() => reader.read(), signal);
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > MAX_RESPONSE_BYTES) throw new Error();
            body += decoder.decode(chunk.value, { stream: true });
        }
        return JSON.parse(body + decoder.decode());
    } finally {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

export class GoogleWorkspaceCalendarSync {
    private readonly connector: Pick<GoogleWorkspaceConnector, 'accessProduct'>;
    private readonly fetcher: typeof fetch;
    private readonly options: Options;

    constructor(connector: Pick<GoogleWorkspaceConnector, 'accessProduct'>, fetcher: typeof fetch = fetch, options: Options = {}) {
        this.connector = connector;
        this.fetcher = fetcher;
        this.options = options;
    }

    private async use<T>(caller: AbortSignal | undefined, work: (access: Access) => Promise<T>): Promise<T> {
        if (caller?.aborted) fail('cancelled');
        const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 45_000);
        const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
        let grant: Access | undefined;
        try { grant = await abortable(() => this.connector.accessProduct('calendar'), signal); }
        catch { return fail(caller?.aborted ? 'cancelled' : 'unavailable'); }
        if (signal.aborted) fail(caller?.aborted ? 'cancelled' : 'unavailable');
        if (!grant || grant.signal.aborted) fail('not_authorized');
        return work({ token: grant.token, signal: AbortSignal.any([signal, grant.signal]) });
    }

    private async request(access: Access, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', query: URLSearchParams,
        id?: string, body?: unknown, etag?: string): Promise<{ status: number; body?: unknown }> {
        if (access.signal.aborted) fail('cancelled');
        const written = method !== 'GET';
        const endpoint = new URL(id === undefined ? EVENTS_URL : `${EVENTS_URL}/${encodeURIComponent(id)}`);
        endpoint.search = query.toString();
        if (written) endpoint.searchParams.set('sendUpdates', 'none');
        let response: Response;
        let dispatched = false;
        try {
            response = await abortable(() => {
                dispatched = true;
                return this.fetcher(endpoint, { method, signal: access.signal, redirect: 'error', cache: 'no-store',
                    headers: { authorization: `Bearer ${access.token}`, accept: 'application/json',
                        ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(etag ? { 'if-match': etag } : {}) },
                    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
            }, access.signal);
            if (response.redirected || (response.status >= 300 && response.status < 400)) throw new Error();
            access.signal.throwIfAborted();
        } catch {
            return fail(written && dispatched ? 'write_outcome_unknown' : access.signal.aborted ? 'cancelled' : 'unavailable');
        }
        const status = response.status;
        if (!response.ok || method === 'DELETE') {
            void response.body?.cancel().catch(() => undefined);
            return { status };
        }
        try {
            const value = await readJson(response, access.signal);
            access.signal.throwIfAborted();
            return { status, body: value };
        } catch {
            return fail(written ? 'write_outcome_unknown' : access.signal.aborted ? 'cancelled' : 'read_incomplete');
        }
    }

    private readStatus(status: number): void {
        if (status === 200) return;
        if (status === 401 || status === 403) fail('not_authorized');
        if (status === 404 || status === 410) fail('not_found');
        fail('unavailable');
    }

    private writeStatus(status: number, success: readonly number[]): void {
        if (success.includes(status)) return;
        if (status === 401 || status === 403) fail('not_authorized');
        if (status === 409 || status === 412) fail('conflict');
        if (status === 408 || status === 425 || status === 429 || status >= 500 || (status >= 200 && status < 300)) {
            fail('write_outcome_unknown');
        }
        fail('write_rejected');
    }

    private async list<T>(access: Access, args: URLSearchParams, rowMapper: (row: Record<string, unknown>) => T): Promise<T[]> {
        const cursors = new Set<string>();
        const events = new Map<string, T>();
        const seenRows = new Map<string, string>();
        for (let i = 0; i < MAX_PAGES; i++) {
            const result = await this.request(access, 'GET', args);
            this.readStatus(result.status);
            const data = record(result.body);
            // Explicit items may be empty; a Calendar collection kind also identifies
            // an empty collection when Google omits the items array.
            if (!data || (data.kind !== undefined && data.kind !== 'calendar#events')) fail('read_incomplete');
            const items = data.items === undefined && data.kind === 'calendar#events' ? [] : data.items;
            if (!Array.isArray(items) || items.length > Number(args.get('maxResults'))) fail('read_incomplete');
            for (const item of items) {
                const row = eventRecord(item, undefined, 'read_incomplete');
                const id = row.id as string;
                if (row.status !== undefined && (typeof row.status !== 'string' || row.status.length > 32)) fail('read_incomplete');
                const mapped = row.status === 'cancelled' ? undefined : rowMapper(row);
                const fingerprint = JSON.stringify([row.status, mapped]);
                if (seenRows.has(id) && seenRows.get(id) !== fingerprint) fail('read_incomplete');
                seenRows.set(id, fingerprint);
                if (mapped !== undefined) events.set(id, mapped);
            }
            const token = data.nextPageToken;
            if (token === undefined || token === '') return [...events.values()];
            if (typeof token !== 'string' || token.length > 4096 || cursors.has(token)) fail('read_incomplete');
            cursors.add(token);
            args.set('pageToken', token);
        }
        return fail('read_incomplete');
    }

    async check(signal?: AbortSignal): Promise<{ ok: true }> {
        const now = this.options.now?.() ?? Date.now();
        const day = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
        const tomorrow = new Date(now + 8 * 3600_000 + 86400_000).toISOString().slice(0, 10);
        return this.use(signal, async access => {
            const result = await this.request(access, 'GET', new URLSearchParams({ maxResults: '1', singleEvents: 'true',
                timeMin: `${day}T00:00:00+08:00`, timeMax: `${tomorrow}T00:00:00+08:00`, timeZone: ZONE, fields: 'kind' }));
            this.readStatus(result.status);
            if (record(result.body)?.kind !== 'calendar#events') fail('read_incomplete');
            return { ok: true };
        });
    }

    async listWindow(window: unknown, signal?: AbortSignal): Promise<{ events: CalendarSyncListEvent[]; complete: true }> {
        const p = record(window);
        if (!p || !allowed(p, ['timeMin', 'timeMax']) || !isInstant(p.timeMin) || !isInstant(p.timeMax)) fail('invalid_input');
        const { timeMin, timeMax } = p;
        const duration = Date.parse(timeMax) - Date.parse(timeMin);
        if (duration <= 0 || duration > MAX_WINDOW_MS) fail('invalid_input');
        return this.use(signal, async access => ({ complete: true, events: await this.list(access,
            new URLSearchParams({ timeMin, timeMax, maxResults: String(PAGE_SIZE), showDeleted: 'false', singleEvents: 'true',
                timeZone: ZONE, fields: LIST_FIELDS }), row => {
                if ((row.summary !== undefined && (typeof row.summary !== 'string' || row.summary.length > 4096))
                    || (row.recurringEventId !== undefined && !isId(row.recurringEventId))) fail('read_incomplete');
                const key = syncKey(row);
                if (key !== undefined && !isKey(key)) fail('read_incomplete');
                return { id: row.id as string, ...(typeof row.status === 'string' ? { status: row.status } : {}),
                    ...(typeof row.summary === 'string' ? { summary: row.summary } : {}), start: readTime(row.start, 'read_incomplete'),
                    ...(key ? { syncKey: key } : {}), ...(row.recurringEventId ? { recurringEventId: row.recurringEventId } : {}) };
            }) }));
    }

    private async find(access: Access, key: string): Promise<{ id: string } | undefined> {
        const matches = await this.list(access, new URLSearchParams({ privateExtendedProperty: `${SYNC_PROPERTY}=${key}`,
            maxResults: String(PAGE_SIZE), showDeleted: 'false', singleEvents: 'false', fields: KEY_FIELDS }), row => {
            if (syncKey(row) !== key) fail('read_incomplete');
            return { id: row.id as string };
        });
        if (matches.length > 1) fail('ambiguous_key');
        return matches[0];
    }

    async findBySyncKey(key: string, signal?: AbortSignal): Promise<{ event: { id: string } | null }> {
        if (!isKey(key)) fail('invalid_input');
        return this.use(signal, async access => ({ event: await this.find(access, key) ?? null }));
    }

    private async get(access: Access, id: string): Promise<ManagedEvent | undefined> {
        const result = await this.request(access, 'GET', new URLSearchParams({ fields: WRITE_FIELDS }), id);
        if (result.status === 404 || result.status === 410) return;
        this.readStatus(result.status);
        const row = eventRecord(result.body, id, 'read_incomplete');
        if (row.status === 'cancelled') return;
        return decodeManaged(row, 'read_incomplete');
    }

    async getManaged(input: unknown, signal?: AbortSignal): Promise<{ event: CalendarSyncEvent }> {
        const p = record(input);
        if (!p || !allowed(p, ['eventId', 'expectedSyncKey']) || !isId(p.eventId) || !isKey(p.expectedSyncKey)) fail('invalid_input');
        const { eventId, expectedSyncKey } = p;
        return this.use(signal, async access => {
            const current = await this.get(access, eventId);
            if (!current) fail('not_found');
            if (current.syncKey !== expectedSyncKey) fail('owner_mismatch');
            return { event: publicEvent(current) };
        });
    }

    async insert(input: unknown, signal?: AbortSignal):
        Promise<{ event: { id: string }; reused: boolean }> {
        const p = record(input);
        if (!p || !allowed(p, ['syncKey', 'event', 'recurrence']) || !isKey(p.syncKey)) fail('invalid_input');
        const key = p.syncKey, event = draft(p.event), recurrence = rule(p.recurrence);
        // Preserves old IDs by reconciling the marker first. A stable new ID also
        // prevents retry/concurrent creation from depending on list visibility.
        const id = `0${key}`;
        return this.use(signal, async access => {
            const existing = await this.find(access, key);
            if (existing) return { event: existing, reused: true };
            const result = await this.request(access, 'POST', new URLSearchParams({ fields: WRITE_FIELDS }), undefined,
                { ...event, id, transparency: 'opaque', extendedProperties: { private: { [SYNC_PROPERTY]: key } }, ...(recurrence ? { recurrence } : {}) });
            if (result.status === 409) {
                const prior = await this.get(access, id);
                if (!prior || prior.syncKey !== key) fail('conflict');
                return { event: { id }, reused: true };
            }
            this.writeStatus(result.status, [200, 201]);
            const created = decodeManaged(eventRecord(result.body, id, 'write_outcome_unknown'), 'write_outcome_unknown');
            if (created.syncKey !== key || created.recurringEventId || !sameRules(created.recurrence, recurrence)
                || !sameTime(created.start, event.start) || !sameTime(created.end, event.end)) fail('write_outcome_unknown');
            return { event: { id }, reused: false };
        });
    }

    async patch(input: unknown, signal?: AbortSignal):
        Promise<{ event: CalendarSyncEvent }> {
        const p = record(input);
        if (!p || !allowed(p, ['eventId', 'expectedSyncKey', 'event', 'expectedRecurrence'])
            || !isId(p.eventId) || !isKey(p.expectedSyncKey)) fail('invalid_input');
        const id = p.eventId, key = p.expectedSyncKey, event = draft(p.event), expected = rule(p.expectedRecurrence);
        return this.use(signal, async access => {
            const current = await this.get(access, id);
            if (!current) fail('not_found');
            if (current.syncKey !== key) fail('owner_mismatch');
            if (current.recurringEventId || !sameRules(current.recurrence, expected)) fail('conflict');
            // Read raw timeZone on each side for conversion. An all-day value never
            // inherits a timezone from a previously timed side.
            const body = { ...event, location: event.location ?? '', start: patchTime(event.start, current.start), end: patchTime(event.end, current.end) };
            const result = await this.request(access, 'PATCH', new URLSearchParams({ fields: WRITE_FIELDS }), id, body, current.etag);
            this.writeStatus(result.status, [200]);
            const updated = decodeManaged(eventRecord(result.body, id, 'write_outcome_unknown'), 'write_outcome_unknown');
            if (updated.syncKey !== current.syncKey || updated.recurringEventId || !sameRules(updated.recurrence, expected)
                || !sameTime(updated.start, event.start) || !sameTime(updated.end, event.end)) fail('write_outcome_unknown');
            return { event: publicEvent(updated) };
        });
    }

    async delete(input: unknown, signal?: AbortSignal): Promise<{ status: 'deleted' | 'already_absent' }> {
        const p = record(input);
        if (!p || !allowed(p, ['eventId', 'expectedSyncKey']) || !isId(p.eventId) || !isKey(p.expectedSyncKey)) fail('invalid_input');
        const { eventId, expectedSyncKey } = p;
        return this.use(signal, async access => {
            const current = await this.get(access, eventId);
            if (!current) return { status: 'already_absent' };
            if (current.syncKey !== expectedSyncKey) fail('owner_mismatch');
            if (current.recurrence || current.recurringEventId) fail('conflict');
            const result = await this.request(access, 'DELETE', new URLSearchParams(), eventId, undefined, current.etag);
            if (result.status === 404 || result.status === 410) return { status: 'already_absent' };
            this.writeStatus(result.status, [204]);
            return { status: 'deleted' };
        });
    }
}
