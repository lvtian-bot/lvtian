export interface NotificationSample {
    capturedAt: number;
    packageName: string;
    appName: string;
    keyHash: string;
    title: string;
    text: string;
}

export type UsageEventName = 'resumed' | 'paused' | 'screen_on' | 'screen_off' | 'locked' | 'unlocked';

export interface UsageSample {
    capturedAt: number;
    packageName: string;
    event: UsageEventName;
}

export type PhoneActivityKind = 'notification' | 'usage';
