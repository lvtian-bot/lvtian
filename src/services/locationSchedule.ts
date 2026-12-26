const MINUTE = 60_000;
export const FOREGROUND_LOCATION_MS = 10 * MINUTE;
export const BACKGROUND_LOCATION_MINUTES = 4 * 60;
const BACKGROUND_START_HOUR = 8;

export function backgroundLocationAllowed(time: number): boolean {
    return new Date(time).getHours() >= BACKGROUND_START_HOUR;
}

// 前后台共用上次成功采集时间，切换应用不重置间隔。系统可能延迟执行，
// 每次实际定位前都要按手机当前时区重新判断是否允许后台采集。
export function locationDelayMs(now: number, lastSampleAt: number | null, foreground: boolean): number {
    const interval = foreground ? FOREGROUND_LOCATION_MS : BACKGROUND_LOCATION_MINUTES * MINUTE;
    const elapsed = lastSampleAt === null ? Infinity : now - lastSampleAt;
    // 手动调早系统时间后，不让未来的旧时间戳一直阻塞采集。
    const remaining = elapsed < 0 ? 0 : Math.max(0, interval - elapsed);
    if (foreground) return remaining;

    if (!backgroundLocationAllowed(now + remaining)) {
        const scheduled = new Date(now + remaining);
        scheduled.setHours(BACKGROUND_START_HOUR, 0, 0, 0);
        return scheduled.getTime() - now;
    }
    return remaining;
}
