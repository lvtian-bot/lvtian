import type { NotificationSample } from '../../shared/phoneActivity';
import { sha256Hex } from '../utils/identityHash';

export interface PhoneNotification {
    key: string;
    packageName: string;
    appName: string;
    timestamp: number;
    title: string | null;
    text: string | null;
    bigText?: string | null;
}

export function notificationSample(item: PhoneNotification, selectedAt: number | undefined): NotificationSample | undefined {
    if (selectedAt === undefined || !Number.isSafeInteger(item.timestamp) || item.timestamp < selectedAt
        || item.packageName === 'com.lvtian' || !/^[a-zA-Z0-9_.]{1,255}$/.test(item.packageName)) return;
    const title = item.title?.trim() ?? '';
    const text = item.bigText?.trim() || item.text?.trim() || '';
    // 设备端在入队前排除常见验证码和凭据提醒，原始 extras、系统通知键不写入存储。
    if (!(title || text) || /验证码|校验码|动态码|口令|密码|\b(?:otp|passcode|password|verification code|security code|login code)\b/i
        .test(title + '\n' + text)) return;
    return {
        capturedAt: item.timestamp,
        packageName: item.packageName,
        appName: (item.appName || item.packageName).slice(0, 128),
        keyHash: sha256Hex(JSON.stringify([item.key, item.timestamp, title, text])),
        title: title.slice(0, 256),
        text: text.slice(0, 2048),
    };
}
