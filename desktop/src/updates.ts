export type UpdateStatus =
    | { phase: 'idle' | 'checking' | 'latest' | 'ready' | 'installing' | 'failed' }
    | { phase: 'available'; version: string }
    | { phase: 'downloading'; percent: number };

export type UpdateAction = 'check' | 'download' | 'install';

export interface UpdateClient {
    check(): Promise<string | undefined>;
    download(): Promise<void>;
    cancel(): void;
    install(): void;
}

type CreateClient = (progress: (percent: number) => void, error: () => void) => UpdateClient;

/** 每次检查对应一个更新实例。超时或重试后，旧实例不能再改变界面或触发安装。 */
export class DesktopUpdates {
    private client?: UpdateClient;
    private timer?: ReturnType<typeof setTimeout>;
    private readonly create: CreateClient;
    private readonly notify: (status: UpdateStatus) => void;
    private status: UpdateStatus = { phase: 'idle' };

    constructor(create: CreateClient, notify: (status: UpdateStatus) => void) {
        this.create = create;
        this.notify = notify;
    }

    get current() { return this.status; }

    private set(status: UpdateStatus, timeout?: number) {
        clearTimeout(this.timer);
        this.status = status;
        if (timeout) this.timer = setTimeout(() => this.fail(), timeout);
        this.notify(status);
    }

    private fail() {
        const active = this.client;
        this.client = undefined;
        this.set({ phase: 'failed' });
        active?.cancel();
    }

    async run(action: UpdateAction) {
        const { phase } = this.status;
        let operation = this.client;
        try {
            if (action === 'check' && ['idle', 'latest', 'failed'].includes(phase)) {
                this.set({ phase: 'checking' }, 20000);
                const client = this.create(percent => {
                    if (this.client !== client || this.status.phase !== 'downloading' || !Number.isFinite(percent)) return;
                    this.set({ phase: 'downloading', percent: Math.max(0, Math.min(100, Math.floor(percent))) }, 90000);
                }, () => {
                    if (this.client === client) this.fail();
                });
                this.client = operation = client;
                const version = await client.check();
                if (this.client !== client) return;
                if (!version) this.client = undefined;
                this.set(version ? { phase: 'available', version } : { phase: 'latest' });
            } else if (action === 'download' && phase === 'available' && this.client) {
                const client = this.client;
                this.set({ phase: 'downloading', percent: 0 }, 90000);
                await client.download();
                if (this.client === client) this.set({ phase: 'ready' });
            } else if (action === 'install' && phase === 'ready' && this.client) {
                this.set({ phase: 'installing' }, 30000);
                this.client.install();
            }
        } catch {
            if (this.client === operation) this.fail();
        }
    }
}
