type TranscriptBlock = { markdown: string } | { start: number; end: number; label: string; text: string };

const timestamp = String.raw`\d{2,}:[0-5]\d:[0-5]\d(?:\.\d{1,3})?`;
const timestampLine = new RegExp(String.raw`^ {0,3}(\*\*)?(\[(` + timestamp
    + String.raw`)\s*[-–—]\s*(` + timestamp + String.raw`)\])(.*)$`);

function millisecondsAt(time: string) {
    const [hours, minutes, seconds] = time.split(':').map(Number);
    return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
}

export function recordingTranscriptBlocks(markdown: string): TranscriptBlock[] {
    const blocks: TranscriptBlock[] = [];
    const lines = markdown.split(/\r\n?|\n/);
    let cursor = 0;
    let fence: string | undefined;
    const appendMarkdown = (to: number) => {
        const text = lines.slice(cursor, to).join('\n');
        if (text.trim()) blocks.push({ markdown: text });
    };

    for (const [index, line] of lines.entries()) {
        const fenceMatch = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
            if (fenceMatch && fenceMatch[1].startsWith(fence) && !fenceMatch[2].trim()) fence = undefined;
            continue;
        }
        if (fenceMatch) {
            fence = fenceMatch[1];
            continue;
        }
        const match = timestampLine.exec(line);
        if (!match) continue;
        const start = millisecondsAt(match[3]);
        const end = millisecondsAt(match[4]);
        const labelEnd = match[1] ? match[5].indexOf('**') : -1;
        if (!Number.isFinite(end) || end < start || (match[1] && labelEnd < 0)) continue;

        appendMarkdown(index);
        const label = labelEnd < 0 ? match[2] : match[2] + match[5].slice(0, labelEnd);
        const text = labelEnd < 0 ? match[5] : match[5].slice(labelEnd + 2);
        blocks.push({ start, end, label, text: text.trimStart() });
        cursor = index + 1;
    }

    if (!cursor) return [{ markdown }];
    appendMarkdown(lines.length);
    return blocks;
}

export function activeRecordingIndex(items: readonly { start: number; end: number }[], position: number) {
    let low = 0;
    let high = items.length;
    while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (items[mid].start <= position) low = mid + 1;
        else high = mid;
    }
    for (let index = low - 1; index >= 0; index--) {
        if (items[index].end > position) return index;
    }
    return -1;
}
