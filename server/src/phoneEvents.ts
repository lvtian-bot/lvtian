import type { NotificationSample, PhoneActivityKind, UsageSample } from '../../shared/phoneActivity.js';
import { readPhoneHistory, writePhoneHistory, type LocationQuery } from './locationHistory.js';

const events = new Set(['resumed', 'paused', 'screen_on', 'screen_off', 'locked', 'unlocked']);

function parseEvent(kind: PhoneActivityKind, input: unknown): NotificationSample | UsageSample | undefined {
    if (!input || typeof input !== 'object') return;
    const { capturedAt, packageName } = input as Partial<UsageSample>;
    if (typeof capturedAt !== 'number' || !Number.isSafeInteger(capturedAt) || capturedAt < 1 || capturedAt > 8.64e15 ||
        typeof packageName !== 'string' || !/^[a-zA-Z0-9_.]{1,255}$/.test(packageName)) return;
    if (kind === 'usage') {
        const { event } = input as Partial<UsageSample>;
        if (event && events.has(event)) return { capturedAt, packageName, event };
        return;
    }
    const { appName, title, text, keyHash } = input as Partial<NotificationSample>;
    if (packageName === 'com.lvtian' || typeof keyHash !== 'string' || !/^[0-9a-f]{64}$/.test(keyHash)
        || typeof appName !== 'string' || appName.length > 128 || typeof title !== 'string' || title.length > 256
        || typeof text !== 'string' || text.length > 2048 || !(title || text)) return;
    return { capturedAt, packageName, appName, title, text, keyHash };
}

export function appendPhoneEvents(workspace: string, scope: string, device: string, kind: PhoneActivityKind, body: unknown) {
    if (!body || typeof body !== 'object' || !('workspaceScope' in body)) return 400;
    if (body.workspaceScope !== scope) return 409;
    if (!('samples' in body) || !Array.isArray(body.samples) || !body.samples.length || body.samples.length > 200) return 400;
    const samples = body.samples.map(item => parseEvent(kind, item));
    if (!samples.every(item => item !== undefined)) return 400;
    return writePhoneHistory(workspace, db => {
        db.exec(`CREATE TABLE IF NOT EXISTS phone_events (
            kind TEXT NOT NULL, captured_at INTEGER NOT NULL, device TEXT NOT NULL, package_name TEXT NOT NULL,
            event_key TEXT NOT NULL, app_name TEXT, title TEXT, content TEXT,
            PRIMARY KEY (kind, captured_at, device, package_name, event_key)
        ) STRICT, WITHOUT ROWID`);
        const insert = db.prepare(`INSERT INTO phone_events
            (kind, captured_at, device, package_name, event_key, app_name, title, content)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
        for (const item of samples) {
            if ('event' in item) {
                insert.run(kind, item.capturedAt, device, item.packageName, item.event, null, null, null);
            } else {
                insert.run(kind, item.capturedAt, device, item.packageName, item.keyHash, item.appName, item.title, item.text);
            }
        }
    });
}

export function readPhoneEvents(workspace: string, kind: PhoneActivityKind, query: LocationQuery) {
    return readPhoneHistory(workspace, 'phone_events', query, (db, from, until, limit) => {
        const rows = db.prepare(`SELECT captured_at, package_name, event_key, app_name, title, content
            FROM phone_events WHERE kind=? AND captured_at >= ? AND captured_at < ?
            ORDER BY captured_at DESC, device DESC, package_name DESC, event_key DESC LIMIT ?`).all(kind, from, until, limit);
        return rows.map(row => ({
            capturedAt: new Date(Number(row.captured_at)).toISOString(), packageName: row.package_name,
            ...(kind === 'usage' ? { event: row.event_key } : { appName: row.app_name, title: row.title, text: row.content }),
        }));
    });
}
