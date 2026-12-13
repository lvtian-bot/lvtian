export function recordingMonth(startedAt: number): string {
    const date = new Date(startedAt);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function formatRecordingTime(milliseconds: number, showHours = false): string {
    const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    const fields = showHours || hours > 0 ? [hours, minutes, seconds % 60] : [minutes, seconds % 60];
    return fields.map(value => String(value).padStart(2, '0')).join(':');
}
