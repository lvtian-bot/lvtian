import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LocationSample } from '../../shared/locationContext.js';
import { privateDirectory, regularFile } from './chatArchive.js';

function validSample(value: unknown): value is LocationSample {
    if (!value || typeof value !== 'object') return false;
    const { capturedAt, latitude, longitude, accuracy, utcOffsetMinutes } = value as Partial<LocationSample>;
    return typeof capturedAt === 'number' && Number.isSafeInteger(capturedAt) && capturedAt > 0 && capturedAt <= 8.64e15
        && typeof latitude === 'number' && Math.abs(latitude) <= 90
        && typeof longitude === 'number' && Math.abs(longitude) <= 180
        && (accuracy === null || (typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy >= 0))
        && typeof utcOffsetMinutes === 'number' && Number.isInteger(utcOffsetMinutes) && Math.abs(utcOffsetMinutes) <= 840;
}

// 低频上传按批次打开数据库，不为未启用定位的工作区创建文件或持有连接。
export function appendLocations(workspace: string, scope: string, fingerprint: string, body: unknown): number {
    if (!body || typeof body !== 'object' || !('workspaceScope' in body)) return 400;
    if (body.workspaceScope !== scope) return 409;
    if (!('samples' in body) || !Array.isArray(body.samples) || !body.samples.length || body.samples.length > 100
        || !body.samples.every(validSample)) return 400;
    const samples = body.samples;
    return writePhoneHistory(workspace, db => {
        db.exec(`CREATE TABLE IF NOT EXISTS locations (
            captured_at INTEGER NOT NULL, device TEXT NOT NULL, latitude REAL NOT NULL,
            longitude REAL NOT NULL, accuracy REAL, utc_offset_minutes INTEGER NOT NULL,
            PRIMARY KEY (captured_at, device)
        ) STRICT, WITHOUT ROWID;`);
        const insert = db.prepare(`INSERT INTO locations
            (captured_at, device, latitude, longitude, accuracy, utc_offset_minutes)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(captured_at, device) DO NOTHING`);
        for (const sample of samples) {
            insert.run(sample.capturedAt, fingerprint, sample.latitude, sample.longitude, sample.accuracy, sample.utcOffsetMinutes);
        }
    });
}

export function writePhoneHistory(workspace: string, write: (db: DatabaseSync) => void): number {
    const directory = privateDirectory(privateDirectory(workspace, '.lvtian'), 'context');
    const file = path.join(directory, 'context.sqlite');
    if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'wx', 0o600));
    regularFile(file);
    const db = new DatabaseSync(file);
    try {
        db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE;');
        write(db);
        db.exec('COMMIT');
        return 200;
    } finally {
        db.close();
    }
}

export interface LocationQuery {
    start?: string;
    end?: string;
    limit?: number;
}

function parseTime(value: string): number {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
        throw new RangeError('invalid_time');
    }
    const time = Date.parse(value);
    if (!Number.isFinite(time) || new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)) {
        throw new RangeError('invalid_time');
    }
    return time;
}

// 限定当前工作区，结果不暴露设备公钥指纹。半开时间范围便于按天连续查询。
export function readPhoneHistory<T>(workspace: string, table: 'locations' | 'phone_events',
    { start, end, limit = 1 }: LocationQuery,
    read: (db: DatabaseSync, from: number, until: number, limit: number) => T[]): T[] {
    const from = start === undefined ? 0 : parseTime(start);
    const until = end === undefined ? Number.MAX_SAFE_INTEGER : parseTime(end);
    if (from >= until || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError('invalid_range');
    const file = path.join(workspace, '.lvtian', 'context', 'context.sqlite');
    if (!fs.existsSync(file)) return [];
    for (const dir of [path.dirname(path.dirname(file)), path.dirname(file)]) {
        if (!fs.lstatSync(dir).isDirectory()) throw new Error('unsafe_context_directory');
    }
    regularFile(file);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        db.exec('PRAGMA trusted_schema=OFF');
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return [];
        return read(db, from, until, limit);
    } finally { db.close(); }
}

export function readLocations(workspace: string, query: LocationQuery) {
    return readPhoneHistory(workspace, 'locations', query, (db, from, until, limit) => {
        const rows = db.prepare(`SELECT captured_at, latitude, longitude, accuracy, utc_offset_minutes
            FROM locations WHERE captured_at >= ? AND captured_at < ?
            ORDER BY captured_at DESC, device DESC LIMIT ?`).all(from, until, limit);
        return rows.map(row => ({
            capturedAt: new Date(Number(row.captured_at)).toISOString(), utcOffsetMinutes: row.utc_offset_minutes,
            latitude: row.latitude, longitude: row.longitude, accuracyMeters: row.accuracy,
        }));
    });
}
