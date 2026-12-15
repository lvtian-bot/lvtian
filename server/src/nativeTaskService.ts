import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseCronInput, parseWeeklyInput, weeklyTime, renderRecurringReminderBatchFraming, renderReminderFraming, ScheduleInputError, type AtInput, type ScheduleCatalogEntry, type ScheduleRecord, type ScheduleTiming, type ScheduleEditResult, type ScheduleDeliveryHistoryResult, type ScheduleDeliveryReceipt, type ScheduleDeliveryRecord } from '@deepseek-ai/dsh-schedule';
import { canonicalClientTimeZone, formatFourDigitYearInstant, parseLocalCalendar, parseOffsetInstant, resolveLocalInstant, RRule } from '@deepseek-ai/dsh-util-time';
import type { SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller';
import { NativeTaskClientError, type NativeTaskClient } from './nativeTaskClient.js';
import { hasOnlyNoChangeOutput, hasReportOnChangeHeader, matchesScheduledInput, NO_TASK_CHANGE } from './nativeTaskQuietPolicy.js';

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
interface QuietGrant { promptHash: string; after: number }
interface Intent extends NativeTaskOperation { fingerprint: string; createQuiet?: true; quietGrant?: QuietGrant }
interface Metadata { version: 1; operations: Intent[] }
export interface NativeTaskReportResult { result: NativeTaskResult; quiet?: true }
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
  const clock = text(value.time, 12);
  // The App also accepts HH:mm. Native Schedule accepts seconds and normalizes fractions.
  const input = /^\d{2}:\d{2}$/.test(clock) ? `${clock}:00` : clock;
  try {
    // Resolve legacy aliases accepted by the App before native Schedule validates the zone.
    const timeZone = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
    if (value.kind === 'weekly') {
      return { kind: 'weekly', ...parseWeeklyInput({ time: input, time_zone: timeZone, weekdays: value.weekdays }) };
    }
    if (!canonicalClientTimeZone(timeZone)) return fail('invalid_input');
    return { kind: 'daily', time: weeklyTime(input).toString({ fractionalSecondDigits: 3 }), timeZone };
  } catch (error) {
    if (error instanceof ScheduleInputError || error instanceof RangeError) return fail('invalid_input');
    throw error;
  }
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
function promptHash(prompt: string): string { return createHash('sha256').update(prompt).digest('hex'); }
function grantFor(record: ScheduleCatalogEntry): QuietGrant {
  // Same-clock and already-delivered occurrences deliberately fall back to normal reporting.
  return { promptHash: promptHash(record.prompt), after: Math.max(Date.now(), Date.parse(record.lastDelivery?.deliveredAt ?? '') || 0) };
}
function publicOperation(intent: Intent): NativeTaskOperation { return { requestId: intent.requestId, status: intent.status, ...(intent.sessionId ? { sessionId: intent.sessionId } : {}), ...(intent.taskId ? { taskId: intent.taskId } : {}) }; }
/** Caller has found a unique native catalog record for this creation's session. */
function confirmCreate(intent: Intent, record: ScheduleCatalogEntry): boolean {
  if (intent.status === 'ready' || record.target.kind !== 'session' || record.target.sessionId !== intent.sessionId
      || recordFingerprint(record) !== intent.fingerprint) return false;
  if (intent.createQuiet && hasReportOnChangeHeader(record.prompt)) intent.quietGrant = grantFor(record);
  delete intent.createQuiet;
  intent.status = 'ready';
  intent.taskId = record.id;
  return true;
}

/** Single-owner boundary. Metadata is correlation only; native Schedule remains the sole scheduler.
 * One instance must exclusively own metadataPath. No unknown write is replayed, including after restart.
 */
export class NativeTaskService {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly inFlight = new Map<string, { fingerprint: string; promise: Promise<NativeTaskOperation> }>();
  private readonly statusReads = new Set<Promise<NativeTaskOperation>>();
  private catalogRead?: Promise<OwnedTask[]>;
  private closing = false;
  constructor(private readonly options: NativeTaskServiceOptions) {}
  private assertOpen(): void { if (this.closing) fail('service_closed'); }
  async close(): Promise<void> {
    this.closing = true;
    this.catalogRead = undefined;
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
        const grant = object(row.quietGrant);
        const quietGrant = row.status === 'ready' && typeof grant.promptHash === 'string' && /^[a-f0-9]{64}$/.test(grant.promptHash)
          && typeof grant.after === 'number' && Number.isSafeInteger(grant.after) && grant.after >= 0
          ? { promptHash: grant.promptHash, after: grant.after } : undefined;
        return { requestId: row.requestId, fingerprint: row.fingerprint, status: row.status as Intent['status'], ...(typeof row.sessionId === 'string' ? { sessionId: row.sessionId } : {}), ...(typeof row.taskId === 'string' ? { taskId: row.taskId } : {}), ...(row.status !== 'ready' && row.createQuiet === true ? { createQuiet: true } : {}), ...(quietGrant ? { quietGrant } : {}) };
      });
      if (new Set(operations.map(row => row.requestId)).size !== operations.length) fail('metadata_invalid');
      return { version: 1, operations };
    } catch { return fail('metadata_invalid'); }
  }
  private async save(data: Metadata): Promise<void> {
    this.catalogRead = undefined;
    await fs.mkdir(path.dirname(this.options.metadataPath), { recursive: true, mode: 0o700 });
    const temp = `${this.options.metadataPath}.${randomUUID()}.tmp`;
    const file = await fs.open(temp, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(data)); await file.sync(); } finally { await file.close(); }
    await fs.rename(temp, this.options.metadataPath);
    this.catalogRead = undefined;
  }
  private async patchUnconfirmedCreate(requestId: string, patch: Partial<Intent>): Promise<void> {
    return this.serial(async () => {
      const data = await this.load();
      const row = data.operations.find(item => item.requestId === requestId) ?? fail('not_found');
      // The catalog may have confirmed the create before the write response arrived.
      if (row.status === 'ready') return;
      Object.assign(row, patch);
      await this.save(data);
    });
  }
  private async fetchCatalog(): Promise<OwnedTask[]> {
    this.assertOpen();
    const data = await this.serial(() => this.load());
    const sessions = new Set(data.operations.flatMap(row => row.sessionId ? [row.sessionId] : []));
    return (await (await this.options.clientFactory()).catalog()).flatMap(row => row.target.kind === 'session' && sessions.has(row.target.sessionId) ? [{ ...row, sessionId: row.target.sessionId }] : []);
  }
  private readCatalog(): Promise<OwnedTask[]> {
    this.assertOpen();
    if (!this.catalogRead) {
      const pending = this.fetchCatalog().finally(() => {
        if (this.catalogRead === pending) {
          this.catalogRead = undefined;
        }
      });
      this.catalogRead = pending;
    }
    return this.catalogRead;
  }
  async catalog(): Promise<OwnedTask[]> {
    return this.readCatalog();
  }
  listOwnedTasks(): Promise<OwnedTask[]> { return this.catalog(); }

  /** Verify that the native session is currently executing this Schedule delivery. */
  async verifiesWorkspaceDelivery(client: NativeTaskClient, sessionId: ScheduleDeliveryReceipt['targetSessionId'], deliveryId: string): Promise<boolean> {
    this.assertOpen();
    const page = await client.events({
      address: { kind: 'session', sessionId },
      maxMessages: 64, turnWindow: { minTurns: 1, minMessages: 1 },
    });
    const events = page.records.map(record => record.event);
    const boundary = events.filter(event => event.type === 'turn/start' || event.type === 'turn/end').at(-1);
    return boundary?.type === 'turn/start' && events.some(event => event.seq > boundary.seq
      && event.type === 'user/message' && object(event.data).id === deliveryId && object(object(event.data).source).kind === 'schedule');
  }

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
      data.operations.push({ requestId, fingerprint: hash, status: 'unknown', ...(hasReportOnChangeHeader(prompt) ? { createQuiet: true } : {}) });
      await this.save(data); return true;
    });
    if (!fresh) return this.getOperationStatus(requestId);
    let session: Awaited<ReturnType<NativeTaskClient['createSession']>>;
    try { session = await client.createSession({ cwd: this.options.workspace, agentPreset: 'standard' }); }
    catch { return this.getOperationStatus(requestId); }
    // Persist the root binding before admitting a native task creation.
    await this.patchUnconfirmedCreate(requestId, { sessionId: session.sessionId, status: 'unknown' });
    try {
      await client.create({ title, prompt, timing: nativeTiming(rule), target: { kind: 'session', sessionId: session.sessionId } });
      this.catalogRead = undefined;
      await this.patchUnconfirmedCreate(requestId, { status: 'pending' });
    } catch (error) {
      if (error instanceof NativeTaskClientError && error.code === 'invalid_input') {
        // DSH rejected the input before writing. Let the caller correct it using the same request id.
        const ready = await this.serial(async () => {
          const data = await this.load();
          const confirmed = data.operations.find(row => row.requestId === requestId && row.status === 'ready');
          if (confirmed) return publicOperation(confirmed);
          data.operations = data.operations.filter(row => row.requestId !== requestId);
          await this.save(data);
        });
        return ready ?? fail('invalid_input');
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
    if (matches.length !== 1) return publicOperation(row);
    return this.serial(async () => {
      const latest = await this.load();
      const intent = latest.operations.find(entry => entry.requestId === requestId) ?? fail('not_found');
      if (confirmCreate(intent, matches[0])) await this.save(latest);
      return publicOperation(intent);
    });
  }
  private async owned(taskId: string): Promise<OwnedTask> {
    text(taskId, 200); const row = (await this.fetchCatalog()).find(entry => entry.id === taskId); return row ?? fail('not_found');
  }
  private async ownedRead(taskId: string): Promise<OwnedTask> {
    text(taskId, 200); const row = (await this.readCatalog()).find(entry => entry.id === taskId); return row ?? fail('not_found');
  }
  async update(taskId: string, input: NativeTaskUpdateInput): Promise<ScheduleEditResult> {
    text(taskId, 200);
    const catalog = await this.fetchCatalog();
    const row = catalog.find(entry => entry.id === taskId) ?? fail('not_found');
    if (!input || typeof input !== 'object' || !input.expected || input.expected.id !== row.id || (input.expected.updatedAt !== undefined && typeof input.expected.updatedAt !== 'string')) fail('invalid_input');
    if (input.active !== undefined && typeof input.active !== 'boolean') fail('invalid_input');
    const patch = { ...(input.title !== undefined ? { title: text(input.title, 120) } : {}), ...(input.prompt !== undefined ? { prompt: text(input.prompt, 16000) } : {}), ...(input.timing !== undefined ? { timing: nativeTiming(timing(input.timing)) } : {}), ...(input.active !== undefined ? { active: input.active } : {}) };
    if (!Object.keys(patch).length) fail('invalid_input');
    const client = await this.options.clientFactory();
    const edit = async () => {
      this.catalogRead = undefined;
      try {
        return await client.edit({ id: row.id, action: 'update', expectedUpdatedAt: input.expected.updatedAt ?? null, patch });
      } finally {
        this.catalogRead = undefined;
      }
    };
    if (patch.prompt === undefined) return edit();
    this.assertOpen();
    return this.serial(async () => {
      const data = await this.load();
      const intent = data.operations.find(entry => entry.sessionId === row.sessionId
        && (entry.status !== 'ready' || entry.taskId === row.id));
      if (!intent) return edit();
      // A prompt edit can destroy the original fingerprint. Finish any independently
      // verifiable create first, using only the server's native catalog, never `expected`.
      const confirmed = intent.status !== 'ready' && catalog.filter(entry => entry.sessionId === row.sessionId).length === 1
        && confirmCreate(intent, row);
      const { quietGrant, createQuiet } = intent;
      // An unknown write or an interruption must not leave stale authority to suppress reports.
      delete intent.quietGrant;
      delete intent.createQuiet;
      if (confirmed || quietGrant || createQuiet) await this.save(data);
      const edited = await edit();
      if ('code' in edited && edited.code === 'schedule_conflict' && (quietGrant || createQuiet)) {
        // The native conflict guarantees no write. Restore the exact prior grant.
        if (quietGrant) intent.quietGrant = quietGrant;
        if (createQuiet) intent.createQuiet = createQuiet;
        await this.save(data);
      } else if ('prompt' in edited && edited.id === row.id && edited.target.kind === 'session'
          && edited.target.sessionId === row.sessionId && intent.status === 'ready'
          && edited.prompt === patch.prompt && hasReportOnChangeHeader(edited.prompt)) {
        intent.quietGrant = grantFor(edited);
        await this.save(data);
      }
      return edited;
    });
  }
  async delete(taskId: string): Promise<ScheduleEditResult> {
    const row = await this.owned(taskId);
    this.catalogRead = undefined;
    try {
      return await (await this.options.clientFactory()).edit({ id: row.id, action: 'delete' });
    } finally {
      this.catalogRead = undefined;
    }
  }
  async history(taskId: string, options: { limit?: number; before?: string } = {}): Promise<ScheduleDeliveryHistoryResult> {
    const row = await this.ownedRead(taskId); const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('invalid_input');
    if (options.before !== undefined) text(options.before, 200);
    return (await this.options.clientFactory()).history({ id: row.id, limit, ...(options.before ? { before: options.before as NonNullable<Parameters<NativeTaskClient['history']>[0]['before']> } : {}) });
  }
  private async selectedDelivery(row: OwnedTask, messageId: string, historyOnly = false): Promise<ScheduleDeliveryRecord> {
    if (!historyOnly && row.lastDelivery?.messageId === messageId) return row.lastDelivery;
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
      if (receipt) return receipt;
      if (!page.nextBefore) return fail('not_found');
      if (cursors.has(page.nextBefore)) break;
      cursors.add(page.nextBefore);
      before = page.nextBefore;
    }
    throw new NativeTaskClientError('remote_failed', 'history');
  }
  async getResult(taskId: string, selectedMessageId?: string): Promise<NativeTaskResult> {
    return (await this.readResult(taskId, selectedMessageId)).result;
  }
  /** Server-only decision. Never forwards the historical prompt or its grant with the result. */
  getReportResult(taskId: string, messageId: string): Promise<NativeTaskReportResult> {
    return this.readResult(taskId, messageId, true);
  }
  private async readResult(taskId: string, selectedMessageId?: string, reporting = false): Promise<NativeTaskReportResult> {
    const row = await this.ownedRead(taskId);
    const delivery: ScheduleDeliveryRecord | undefined = selectedMessageId === undefined ? row.lastDelivery : await this.selectedDelivery(row, text(selectedMessageId, 200));
    const result: NativeTaskResult = { taskId, status: delivery ? 'unknown' : 'not_delivered', assistantText: [], truncated: false };
    if (!delivery) return { result };
    const { messageId, scheduledAt, deliveredAt, targetSessionId } = delivery;
    result.delivery = { messageId, scheduledAt, deliveredAt, targetSessionId };
    const client = await this.options.clientFactory(); const projection = await client.projections({ sessionId: targetSessionId });
    if (!projection || projection.kind !== 'sequenced') return { result };
    let beforeSeq: number | undefined; const events: SessionWireEvent[] = [];
    let remainingPages = 20;
    for (let count = 0; count < 20; count++) {
      const page = await client.events({ address: { kind: 'session', sessionId: delivery.targetSessionId }, throughSeq: projection.asOfSeq, maxMessages: 100, ...(beforeSeq !== undefined ? { beforeSeq } : {}) });
      events.unshift(...page.records.map(record => record.event));
      remainingPages = page.hasMore ? 19 - count : 0;
      const delivered = events.find(event => event.type === 'user/message' && object(event.data).id === delivery.messageId);
      if (delivered && events.some(event => event.type === 'turn/start' && event.seq < delivered.seq)) break;
      if (!page.hasMore) break;
      const next = page.records[0]?.event.seq;
      if (next === undefined || (beforeSeq !== undefined && next >= beforeSeq)) { result.truncated = true; break; }
      beforeSeq = next; if (count === 19) result.truncated = true;
    }
    events.sort((a, b) => a.seq - b.seq);
    const delivered = events.find(event => event.type === 'user/message' && object(event.data).id === delivery.messageId);
    if (!delivered) return { result };
    const start = events.filter(event => event.type === 'turn/start' && event.seq < delivered.seq).at(-1);
    const turn = object(start?.data).turn;
    if (!start || typeof turn !== 'number') return { result };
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
    if (reporting && end && result.endReason === 'completed' && !result.truncated
        && result.assistantText.length === 1 && result.assistantText[0] === NO_TASK_CHANGE) {
      try {
        const grant = await this.getQuietGrant(row, delivery);
        if (grant) {
          // A native prune can refer to an older turn outside the current page. Missing originals veto silence.
          let earliest = start.seq;
          for (const e of events) if (e.seq > start.seq && e.seq < end.seq && e.type === 'compaction/prune') {
            const seq = object(object(e.data).shadowedRange).start;
            if (typeof seq === 'number') earliest = Math.min(earliest, seq);
          }
          while (remainingPages-- > 0 && events[0]!.seq > earliest) {
            const beforeSeq = events[0]!.seq;
            const page = await client.events({ address: { kind: 'session', sessionId: targetSessionId }, throughSeq: projection.asOfSeq, maxMessages: 100, beforeSeq });
            if (!page.records.length || page.records.some(record => record.event.seq >= beforeSeq)) return { result };
            events.unshift(...page.records.map(record => record.event).sort((a, b) => a.seq - b.seq));
            if (!page.hasMore) break;
          }
          if (!hasOnlyNoChangeOutput(events, start, delivered, end)) return { result };
          // The catalog's latest receipt has no sent-prompt snapshot. Query history
          // only for a quiet candidate with an authorization, not ordinary results.
          const historic: ScheduleDeliveryRecord = delivery === row.lastDelivery ? await this.selectedDelivery(row, messageId, true) : delivery;
          const prompt = historic.prompt;
          if (historic.targetSessionId === targetSessionId && historic.deliveredAt === deliveredAt && historic.scheduledAt === scheduledAt
              && typeof prompt === 'string' && hasReportOnChangeHeader(prompt) && promptHash(prompt) === grant.promptHash
              // Session-target recurring runs may use batch framing for a single reminder.
              // Exact native framing accepts that envelope but rules out shared receipts.
              && (matchesScheduledInput(messageId, renderReminderFraming({ id: row.id, prompt, scheduledAt }), delivered)
                || matchesScheduledInput(messageId, renderRecurringReminderBatchFraming([{ record: { id: row.id, prompt }, occurrenceAt: scheduledAt }]), delivered))
              && (delivery !== row.lastDelivery || (await this.getQuietGrant(row, delivery))?.promptHash === grant.promptHash)) {
            return { result, quiet: true };
          }
        }
      } catch { /* Missing quiet evidence must never block the original reporting path. */ }
    }
    return { result };
  }
  private getQuietGrant(row: OwnedTask, receipt: ScheduleDeliveryReceipt): Promise<QuietGrant | undefined> {
    return this.serial(async () => {
      const { operations } = await this.load();
      const grant = operations.find(entry => entry.status === 'ready' && entry.taskId === row.id && entry.sessionId === row.sessionId)?.quietGrant;
      return grant && receipt.targetSessionId === row.sessionId && Date.parse(receipt.deliveredAt) > grant.after ? grant : undefined;
    });
  }
}
