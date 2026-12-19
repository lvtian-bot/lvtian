export interface RecordingSegment { start: number; end: number; speaker?: number; text: string }

function milliseconds(time: string) {
    const [hours, minutes, seconds, ms] = time.split(/[:.]/).map(Number);
    return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

export function parseTranscript(markdown: string): RecordingSegment[] {
    // The number survives language changes, including previously written Chinese documents.
    const pattern = /^\*\*\[([\d:]{8}\.\d{3})–([\d:]{8}\.\d{3})\](?: [^\d*]+(\d+))?\*\*　(.+)$/;
    const [title, ...lines] = markdown.trim().split(/\r?\n/);
    if (!title.startsWith('# ')) throw new Error('Missing transcript title');
    const items = lines.filter(Boolean).map(line => {
        const match = pattern.exec(line);
        if (!match) throw new Error('Invalid transcript');
        return {
            start: milliseconds(match[1]), end: milliseconds(match[2]),
            speaker: match[3] ? Number(match[3]) : undefined, text: match[4].replace(/\\(.)/g, '$1'),
        };
    });
    if (!items.length) throw new Error('Missing transcript');
    return items;
}
