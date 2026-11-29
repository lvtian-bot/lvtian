import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseCronInput, ScheduleInputError, type AtInput, type ScheduleCatalogEntry, type ScheduleRecord, type ScheduleTiming, type ScheduleEditResult, type ScheduleDeliveryHistoryResult, type ScheduleDeliveryReceipt } from '@deepseek-ai/dsh-schedule';
import { canonicalClientTimeZone, formatFourDigitYearInstant, parseLocalCalendar, parseOffsetInstant, resolveLocalInstant, RRule } from '@deepseek-ai/dsh-util-time';
import type { SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller';
import { NativeTaskClientError, type NativeTaskClient } from './nativeTaskClient.js';

export type NativeTaskTiming =
  | { kind: 'at'; at: AtInput }
  | { kind: 'after'; afterSeconds: number }
  | { kind: 'every'; everySeconds: number }
  | { kind: 'daily'; time: string; timeZone: string }
  | { kind: 'weekly'; time: string; timeZone: string; weekdays: number[] }
  | { kind: 'cron'; expression: string; timeZone: string }
  | { kind: 'rrule'; rrule: string };
type NormalizedTiming = Exclude<NativeTaskTiming, { kind: 'at' }> | { kind: 'at'; at: string };
export interface NativeTaskCreateInput { requestId: string; title: string; prompt: string; timing: NativeTaskTiming }
export interface NativeTaskUpdateInput { expected: ScheduleRecord & { updatedAt?: string }; title?: string; prompt?: string; timing?: NativeTaskTiming; active?: boolean }
export interface NativeTaskOperation { requestId: string; status: 'pending' | 'unknown' | 'ready'; sessionId?: string; taskId?: string }
export interface NativeTaskResult {
  taskId: string;
  delivery?: ScheduleDeliveryReceipt;
  status: 'unknown' | 'not_delivered' | 'ended';
  turn?: number;
  endReason?: string;
  assistantText: string[];
  truncated: boolean;
  /** Reporting-only diagnostic; never substitutes for native execution outcome. */
  evidenceIssue?: 'delivery_unavailable';
}
export interface NativeTaskServiceOptions { clientFactory: () => Promise<NativeTaskClient>; metadataPath: string; workspace: string }
export class NativeTaskServiceError extends Error {
  readonly httpStatus: number;
  constructor(readonly code: 'invalid_input' | 'request_conflict' | 'not_found' | 'metadata_invalid' | 'service_closed') {
    super(`Native task service: ${code}`); this.name = 'NativeTaskServiceError';
    this.httpStatus = code === 'invalid_input' ? 400 : code === 'request_conflict' ? 409 : code === 'not_found' ? 404 : 503;
  }
}
type OwnedTask = ScheduleCatalogEntry & { sessionId: string };
interface Intent extends NativeTaskOperation { fingerprint: string }
interface Metadata { version: 1; operations: Intent[] }
function fail(code: ConstructorParameters<typeof NativeTaskServiceError>[0]): never { throw new NativeTaskServiceError(code); }
function text(value: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail('invalid_input');
  return value.trim();
}
function absoluteTime(value: AtInput): string {
  let epoch: number | undefined;
  if (typeof value === 'string') {
    const parsed = parseOffsetInstant(value.trim());
    if (parsed.kind === 'accepted') epoch = parsed.epoch;
  } else if (value && typeof value.date === 'string' && typeof value.time === 'string' && typeof value.time_zone === 'string') {
    const local = parseLocalCalendar(value.date, value.time);
    const zone = canonicalClientTimeZone(value.time_zone);
    if (local.kind === 'accepted' && zone) epoch = resolveLocalInstant(local.time, zone);
  }
  const at = epoch === undefined ? undefined : formatFourDigitYearInstant(epoch);
  return at ?? fail('invalid_input');
}
function timing(value: NativeTaskTiming): NormalizedTiming {
  if (!value || typeof value !== 'object') fail('invalid_input');
  if (value.kind === 'at') return { kind: 'at', at: absoluteTime(value.at) };
  if (value.kind === 'after') {
    if (!Number.isSafeInteger(value.afterSeconds) || value.afterSeconds <= 0) fail('invalid_input');
    return { kind: 'after', afterSeconds: value.afterSeconds };
  }
  if (value.kind === 'every') {
    if (!Number.isSafeInteger(value.everySeconds)) fail('invalid_input');
    return { kind: 'every', everySeconds: value.everySeconds };
  }
  if (value.kind === 'cron') {
    try { return { kind: 'cron', ...parseCronInput({ expression: value.expression, time_zone: value.timeZone }) }; }
    catch (error) { if (error instanceof ScheduleInputError) return fail('invalid_input'); throw error; }
  }
  if (value.kind === 'rrule') {
    if (typeof value.rrule !== 'string') fail('invalid_input');
    const parsed = RRule.parse(value.rrule);
    if (parsed.kind !== 'accepted') fail('invalid_input');
    return { kind: 'rrule', rrule: parsed.rule.expression };
  }
  if (value.kind !== 'daily' && value.kind !== 'weekly') fail('invalid_input');
  const zone = text(value.timeZone, 100);
  let timeZone: string;
  try { timeZone = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone; } catch { return fail('invalid_input'); }
  // Intl also accepts bare UTC offsets, while native Schedule requires UTC/IANA.
  if (timeZone !== 'UTC' && !timeZone.includes('/')) fail('invalid_input');
  const input = text(value.time, 12);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/.test(input)) fail('invalid_input');
  const time = input.length === 5 ? `${input}:00.000` : input.includes('.') ? input.padEnd(12, '0') : `${input}.000`;
  if (value.kind === 'daily') return { kind: 'daily', time, timeZone };
  if (!Array.isArray(value.weekdays) || !value.weekdays.length || value.weekdays.length > 7 || value.weekdays.some(day => !Number.isInteger(day) || day < 1 || day > 7) || new Set(value.weekdays).size !== value.weekdays.length) fail('invalid_input');
  return { kind: 'weekly', time, timeZone, weekdays: [...value.weekdays].sort((a, b) => a - b) };
}
function fingerprint(title: string, prompt: string, rule: NormalizedTiming): string {
  return createHash('sha256').update(JSON.stringify({ title, prompt, timing: rule })).digest('hex');
}
function nativeTiming(rule: NormalizedTiming): ScheduleTiming {
  switch (rule.kind) {
    case 'at': case 'rrule': return rule;
    case 'after': return { kind: 'after', after_seconds: rule.afterSeconds };
    case 'every': return { kind: 'every', every_seconds: rule.everySeconds };
    case 'daily': return { kind: 'daily', daily: { time: rule.time, time_zone: rule.timeZone } };
    case 'weekly': return { kind: 'weekly', weekly: { time: rule.time, time_zone: rule.timeZone, weekdays: rule.weekdays } };
    case 'cron': return { kind: 'cron', cron: { expression: rule.expression, time_zone: rule.timeZone } };
  }
}
function recordFingerprint(record: ScheduleRecord): string {
  const { title, prompt } = record;
  switch (record.kind) {
    case 'at': return fingerprint(title, prompt, { kind: 'at', at: record.scheduledAt });
    case 'after': return fingerprint(title, prompt, { kind: 'after', afterSeconds: record.afterSeconds });
    case 'every': return fingerprint(title, prompt, { kind: 'every', everySeconds: record.everySeconds });
    case 'daily': return fingerprint(title, prompt, timing({ kind: 'daily', time: record.time, timeZone: record.timeZone }));
    case 'weekly': return fingerprint(title, prompt, timing({ kind: 'weekly', time: record.time, timeZone: record.timeZone, weekdays: record.weekdays }));
    case 'cron': return fingerprint(title, prompt, { kind: 'cron', expression: record.expression, timeZone: record.timeZone });
    case 'rrule': return fingerprint(title, prompt, { kind: 'rrule', rrule: record.rrule });
  }
}
function object(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function publicOperation(intent: Intent): NativeTaskOperation { return { requestId: intent.requestId, status: intent.status, ...(intent.sessionId ? { sessionId: intent.sessionId } : {}), ...(intent.taskId ? { taskId: intent.taskId } : {}) }; }

/** Single-owner boundary. Metadata is correlation only; native Schedule remains the sole scheduler.
 * One instance must exclusively own metadataPath. No unknown write is replayed, including after restart.
 */
export class NativeTaskService {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly inFlight = new Map<string, { fingerprint: string; promise: Promise<NativeTaskOperation> }>();
  private readonly statusReads = new Set<Promise<NativeTaskOperation>>();
  private closing = false;
  constructor(private readonly options: NativeTaskServiceOptions) {}
  private assertOpen(): void { if (this.closing) fail('service_closed'); }
  async close(): Promise<void> {
    this.closing = true;
    // No future status/create call is admitted; finish already-admitted metadata writes
    // before the runtime releases its parent-process ownership lease.
    await Promise.allSettled([...this.inFlight.values()].map(row => row.promise).concat([...this.statusReads]));
    await this.chain;
  }
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run, run); this.chain = next.catch(() => undefined); return next;
  }
  private async load(): Promise<Metadata> {
    let raw: string;
    try { raw = await fs.readFile(this.options.metadataPath, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, operations: [] }; throw error; }
    try {
      const data = object(JSON.parse(raw) as unknown);
      if (data.version !== 1 || !Array.isArray(data.operations)) fail('metadata_invalid');
      const operations: Intent[] = data.operations.map((entry: unknown) => {
        const row = object(entry);
        if (typeof row.requestId !== 'string' || !row.requestId || typeof row.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.fingerprint) || !['pending', 'unknown', 'ready'].includes(String(row.status)) || (row.sessionId !== undefined && typeof row.sessionId !== 'string') || (row.taskId !== undefined && typeof row.taskId !== 'string') || (row.status === 'ready' && (!row.sessionId || !row.taskId))) fail('metadata_invalid');
        return { requestId: row.requestId, fingerprint: row.fingerprint, status: row.status as Intent['status'], ...(typeof row.sessionId === 'string' ? { sessionId: row.sessionId } : {}), ...(typeof row.taskId === 'string' ? { taskId: row.taskId } : {}) };
      });
      if (new Set(operations.map(row => row.requestId)).size !== operations.length) fail('metadata_invalid');
      return { version: 1, operations };
    } catch { return fail('metadata_invalid'); }
  }
  private async save(data: Metadata): Promise<void> {
    await fs.mkdir(path.dirname(this.options.metadataPath), { recursive: true, mode: 0o700 });
    const temp = `${this.options.metadataPath}.${randomUUID()}.tmp`;
    const file = await fs.open(temp, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(data)); await file.sync(); } finally { await file.close(); }
    await fs.rename(temp, this.options.metadataPath);
  }
  private async patch(requestId: string, patch: Partial<Intent>): Promise<Intent> {
    return this.serial(async () => { const data = await this.load(); const row = data.operations.find(item => item.requestId === requestId); if (!row) return fail('not_found'); Object.assign(row, patch); await this.save(data); return row; });
  }
  async catalog(): Promise<OwnedTask[]> {
    this.assertOpen();
    const data = await this.serial(() => this.load());
    const sessions = new Set(data.operations.flatMap(row => row.sessionId ? [row.sessionId] : []));
    return (await (await this.options.clientFactory()).catalog()).flatMap(row => row.target.kind === 'session' && sessions.has(row.target.sessionId) ? [{ ...row, sessionId: row.target.sessionId }] : []);
  }
  listOwnedTasks(): Promise<OwnedTask[]> { return this.catalog(); }
  create(input: NativeTaskCreateInput): Promise<NativeTaskOperation> {
    this.assertOpen();
    if (!input || typeof input !== 'object') fail('invalid_input');
    const requestId = text(input.requestId, 200); const title = text(input.title, 120); const prompt = text(input.prompt, 16000); const rule = timing(input.timing);
    const hash = fingerprint(title, prompt, rule);
    const existing = this.inFlight.get(requestId);
    if (existing) { if (existing.fingerprint !== hash) return Promise.reject(new NativeTaskServiceError('request_conflict')); return existing.promise; }
    const promise = this.begin(requestId, title, prompt, rule, hash).finally(() => { this.inFlight.delete(requestId); });
    this.inFlight.set(requestId, { fingerprint: hash, promise }); return promise;
  }
  private async begin(requestId: string, title: string, prompt: string, rule: NormalizedTiming, hash: string): Promise<NativeTaskOperation> {
    // A connection failure before the first native write is safe to retry. Do not
    // reserve the id as unknown until a usable host is available.
    const client = await this.options.clientFactory();
    this.assertOpen();
    const fresh = await this.serial(async () => {
      const data = await this.load(); const old = data.operations.find(row => row.requestId === requestId);
      if (old) { if (old.fingerprint !== hash) fail('request_conflict'); return false; }
      if (rule.kind === 'at' && Date.parse(rule.at) <= Date.now()) fail('invalid_input');
      data.operations.push({ requestId, fingerprint: hash, status: 'unknown' }); await this.save(data); return true;
    });
    if (!fresh) return this.getOperationStatus(requestId);
    let session: Awaited<ReturnType<NativeTaskClient['createSession']>>;
    try { session = await client.createSession({ cwd: this.options.workspace, agentPreset: 'standard' }); }
    catch { return this.getOperationStatus(requestId); }
    // Persist the root binding before admitting a native task creation.
    await this.patch(requestId, { sessionId: session.sessionId, status: 'unknown' });
    try {
      await client.create({ title, prompt, timing: nativeTiming(rule), target: { kind: 'session', sessionId: session.sessionId } });
      await this.patch(requestId, { status: 'pending' });
    } catch (error) {
      if (error instanceof NativeTaskClientError && error.code === 'invalid_input') {
        // DSH rejected the input before writing. Let the caller correct it using the same request id.
        await this.serial(async () => {
          const data = await this.load();
          data.operations = data.operations.filter(row => row.requestId !== requestId);
          await this.save(data);
        });
        return fail('invalid_input');
      }
    }
    return this.getOperationStatus(requestId);
  }
  getOperationStatus(requestId: string): Promise<NativeTaskOperation> {
    this.assertOpen();
    const promise = this.readOperationStatus(requestId).finally(() => this.statusReads.delete(promise));
    this.statusReads.add(promise);
    return promise;
  }
  private async readOperationStatus(requestId: string): Promise<NativeTaskOperation> {
    requestId = text(requestId, 200);
    const data = await this.serial(() => this.load()); const row = data.operations.find(item => item.requestId === requestId); if (!row) return fail('not_found');
    if (!row.sessionId || row.status === 'ready') return publicOperation(row);
    const matches = (await (await this.options.clientFactory()).catalog()).filter(entry => entry.target.kind === 'session' && entry.target.sessionId === row.sessionId);
    if (matches.length === 1 && recordFingerprint(matches[0]) === row.fingerprint) return publicOperation(await this.patch(requestId, { status: 'ready', taskId: matches[0].id }));
    return publicOperation(row);
  }
  private async owned(taskId: string): Promise<OwnedTask> {
    text(taskId, 200); const row = (await this.catalog()).find(entry => entry.id === taskId); return row ?? fail('not_found');
  }
  async update(taskId: string, input: NativeTaskUpdateInput): Promise<ScheduleEditResult> {
    const row = await this.owned(taskId);
    if (!input || typeof input !== 'object' || !input.expected || input.expected.id !== row.id || (input.expected.updatedAt !== undefined && typeof input.expected.updatedAt !== 'string')) fail('invalid_input');
    if (input.active !== undefined && typeof input.active !== 'boolean') fail('invalid_input');
    const patch = { ...(input.title !== undefined ? { title: text(input.title, 120) } : {}), ...(input.prompt !== undefined ? { prompt: text(input.prompt, 16000) } : {}), ...(input.timing !== undefined ? { timing: nativeTiming(timing(input.timing)) } : {}), ...(input.active !== undefined ? { active: input.active } : {}) };
    if (!Object.keys(patch).length) fail('invalid_input');
    return (await this.options.clientFactory()).edit({ id: row.id, action: 'update', expectedUpdatedAt: input.expected.updatedAt ?? null, patch });
  }
  async delete(taskId: string): Promise<ScheduleEditResult> {
    const row = await this.owned(taskId); return (await this.options.clientFactory()).edit({ id: row.id, action: 'delete' });
  }
  async history(taskId: string, options: { limit?: number; before?: string } = {}): Promise<ScheduleDeliveryHistoryResult> {
    const row = await this.owned(taskId); const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('invalid_input');
    if (options.before !== undefined) text(options.before, 200);
    return (await this.options.clientFactory()).history({ id: row.id, limit, ...(options.before ? { before: options.before as NonNullable<Parameters<NativeTaskClient['history']>[0]['before']> } : {}) });
  }
  private async selectedDelivery(row: OwnedTask, messageId: string): Promise<ScheduleDeliveryReceipt> {
    if (row.lastDelivery?.messageId === messageId) return row.lastDelivery;
    const client = await this.options.clientFactory();
    let before: Parameters<NativeTaskClient['history']>[0]['before'];
    const cursors = new Set<string>();
    // Receipt ownership must come from this task's native history, not merely a
    // matching user message in its session (which can also contain other tasks).
    for (let count = 0; count < 20; count++) {
      const page = await client.history({ id: row.id, limit: 100, ...(before !== undefined ? { before } : {}) });
      if ('code' in page) {
        if (page.code === 'schedule_not_found') return fail('not_found');
        break; // A disappearing cursor cannot prove the selected receipt absent.
      }
      const receipt = page.records.find(record => record.messageId === messageId);
      if (receipt) return { messageId: receipt.messageId, scheduledAt: receipt.scheduledAt, deliveredAt: receipt.deliveredAt, targetSessionId: receipt.targetSessionId };
      if (!page.nextBefore) return fail('not_found');
      if (cursors.has(page.nextBefore)) break;
      cursors.add(page.nextBefore);
      before = page.nextBefore;
    }
    throw new NativeTaskClientError('remote_failed', 'history');
  }
  async getResult(taskId: string, selectedMessageId?: string): Promise<NativeTaskResult> {
    const row = await this.owned(taskId);
    const delivery = selectedMessageId === undefined ? row.lastDelivery : await this.selectedDelivery(row, text(selectedMessageId, 200));
    const result: NativeTaskResult = { taskId, status: delivery ? 'unknown' : 'not_delivered', assistantText: [], truncated: false, ...(delivery ? { delivery } : {}) };
    if (!delivery) return result;
    const client = await this.options.clientFactory(); const projection = await client.projections({ sessionId: delivery.targetSessionId });
    if (!projection || projection.kind !== 'sequenced') return result;
    let beforeSeq: number | undefined; const events: SessionWireEvent[] = [];
    for (let count = 0; count < 20; count++) {
      const page = await client.page({ address: { kind: 'session', sessionId: delivery.targetSessionId }, throughSeq: projection.asOfSeq, maxMessages: 100, ...(beforeSeq !== undefined ? { beforeSeq } : {}) });
      events.unshift(...page.records.map(record => record.event));
      const delivered = events.find(event => event.type === 'user/message' && object(event.data).id === delivery.messageId);
      if (delivered && events.some(event => event.type === 'turn/start' && event.seq < delivered.seq)) break;
      if (!page.hasMore) break;
      const next = page.records[0]?.event.seq;
      if (next === undefined || (beforeSeq !== undefined && next >= beforeSeq)) { result.truncated = true; break; }
      beforeSeq = next; if (count === 19) result.truncated = true;
    }
    events.sort((a, b) => a.seq - b.seq);
    const delivered = events.find(event => event.type === 'user/message' && object(event.data).id === delivery.messageId);
    if (!delivered) return result;
    const start = events.filter(event => event.type === 'turn/start' && event.seq < delivered.seq).at(-1);
    const turn = object(start?.data).turn;
    if (typeof turn !== 'number') return result;
    result.turn = turn;
    const end = events.find(event => event.type === 'turn/end' && object(event.data).turn === turn && event.seq > delivered.seq);
    for (const event of events) {
      const data = object(event.data);
      if (event.type !== 'assistant/message' || event.seq <= delivered.seq || data.turn !== turn || data.interrupted === true) continue;
      const content = object(data.message).content;
      if (!Array.isArray(content)) continue;
      const answer = content.flatMap((block: unknown) => { const part = object(block); return part.type === 'text' && typeof part.text === 'string' ? [part.text] : []; }).join('');
      if (answer) result.assistantText.push(answer);
    }
    if (end) { result.status = 'ended'; const reason = object(object(end.data).reason).kind; if (typeof reason === 'string') result.endReason = reason; }
    // An open persisted turn is not proof the process is currently running (or awaiting approval).
    return result;
  }
}
