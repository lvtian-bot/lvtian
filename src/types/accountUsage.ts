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

export interface ChatGptSubscriptionInfo {
    billingPeriod: string | null;
    renewsAt: string | null;
    expiresAt: string | null;
    cancelsAt: string | null;
    isDelinquent: boolean;
}

export interface ChatGptUsageSection {
    status: 'ok' | 'unconfigured' | 'auth_expired' | 'error';
    planType: string | null;
    windows: ChatGptUsageWindow[];
    credits: ChatGptCredits | null;
    subscription: ChatGptSubscriptionInfo | null;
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

export interface AccountUsageSnapshot {
    activeProvider: string;
    activeModel: string;
    fetchedAt: number;
    chatgpt: ChatGptUsageSection;
    deepseek: DeepSeekUsageSection;
}
