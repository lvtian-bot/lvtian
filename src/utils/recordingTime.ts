export function recordingMonth(startedAt: number): string {
    const date = new Date(startedAt);
    return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function recordingTimestamp(date: Date): string {
    const twoDigits = (number: number) => String(number).padStart(2, '0');
    const day = [date.getFullYear(), twoDigits(date.getMonth() + 1), twoDigits(date.getDate())].join('-');
    const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(twoDigits).join('-');
    return day + '_' + time;
}

export const yearPart = /^\d{4}$/;
export const monthPart = /^(?:0[1-9]|1[0-2])$/;
export const timestampPattern = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/;

// The directory controls pairing even after a file was moved by hand.
export function recordingDate(title: string, month: string, fallback: number) {
    const [year, m] = month.split('/').map(Number);
    const date = timestampPattern.test(title) ? new Date(title.slice(0, 10) + 'T' + title.slice(11).replace(/-/g, ':')) : null;
    if (date && recordingMonth(date.getTime()) === month) return date.getTime();
    if (Number.isFinite(fallback) && recordingMonth(fallback) === month) return fallback;
    return new Date(year, m - 1, 1).getTime();
}

export function formatRecordingTime(milliseconds: number, showHours = false): string {
    const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    const fields = showHours || hours > 0 ? [hours, minutes, seconds % 60] : [minutes, seconds % 60];
    return fields.map(value => String(value).padStart(2, '0')).join(':');
}
