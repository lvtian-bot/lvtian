// Android 挂起 JS 时计时器可能迟到。恢复前台时按原截止时间结束已经超时的请求。
const deadlines = new Map<() => void, number>();

export function scheduleHttpDeadline(deadline: number, onTimeout: () => void): () => void {
    const expire = () => {
        if (deadlines.delete(expire)) {
            clearTimeout(timer);
            onTimeout();
        }
    };
    const timer = setTimeout(expire, Math.max(0, deadline - Date.now()));
    deadlines.set(expire, deadline);
    return () => {
        clearTimeout(timer);
        deadlines.delete(expire);
    };
}

export function expireOverdueHttpRequests(now: number): void {
    for (const [expire, deadline] of deadlines) {
        if (now >= deadline) expire();
    }
}
