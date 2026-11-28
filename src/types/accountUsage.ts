export interface ChatGptUsageWindow {
    limitWindowSeconds: number;
    usedPercent: number;
    remainingPercent: number;
    resetAt: number | null;
    resetAfterSeconds: number | null;
}

export interface ChatGptCredits {
    hasCredits: boolean;
    unlimited: boolean;
    balance: string | null;
}

export interface ChatGptUsageSection {
    status: 'ok' | 'unconfigured' | 'auth_expired' | 'rate_limited' | 'error';
    planType: string | null;
    windows: ChatGptUsageWindow[];
    credits: ChatGptCredits | null;
    retryAfterAt?: number | null;
    errorCode?: string;
}

export interface DeepSeekBalanceItem {
    currency: string;
    totalBalance: string;
    grantedBalance: string;
    toppedUpBalance: string;
}

export interface DeepSeekUsageSection {
    status: 'ok' | 'unconfigured' | 'auth_invalid' | 'error';
    isAvailable: boolean | null;
    balances: DeepSeekBalanceItem[];
    errorCode?: string;
}

export type AccountUsageScope = 'all' | 'active';

export interface AccountUsageSnapshot {
    activeProvider: string;
    activeModel: string;
    fetchedAt: number;
    chatgpt: ChatGptUsageSection | null;
    deepseek: DeepSeekUsageSection | null;
}

let lastChangeStamp = 0;

export function nextAccountUsageStamp(): number {
    lastChangeStamp = Math.max(Date.now(), lastChangeStamp + 1);
    return lastChangeStamp;
}
