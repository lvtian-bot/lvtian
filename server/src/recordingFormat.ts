import type { RecordingManifest } from '../../shared/recordingProtocol.js';

export const defaultRecordingExtension = '.m4a';
const supportedExtensionPattern = /^\.(?:m4a|aac|mp3)$/i;

export function isSupportedRecordingExtension(value: unknown): value is string {
    return typeof value === 'string' && supportedExtensionPattern.test(value);
}

export function recordingExtension(value?: string): string {
    return value ?? defaultRecordingExtension;
}

export function optionalRecordingExtension(value?: string): string | undefined {
    return !value || value === defaultRecordingExtension ? undefined : value;
}

export function splitRecordingFileName(name: string): { title: string; extension: string } | undefined {
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return undefined;
    const extension = name.slice(dot);
    if (!isSupportedRecordingExtension(extension)) return undefined;
    return { title: name.slice(0, dot), extension };
}

export function recordingFileName(recording: { title: string; extension?: string }): string {
    return recording.title + recordingExtension(recording.extension);
}

export function recordingMimeType(extension?: string): string {
    switch (recordingExtension(extension).toLowerCase()) {
        case '.aac': return 'audio/aac';
        case '.mp3': return 'audio/mpeg';
        default: return 'audio/mp4';
    }
}

// 默认 .m4a 省略 extension，保证既有 manifest.json 与哈希 ID 字节级兼容。
export function canonicalRecordingManifest(meta: RecordingManifest): RecordingManifest {
    const canonical: RecordingManifest = {
        title: meta.title,
        month: meta.month,
        startedAt: meta.startedAt,
        size: meta.size,
        hashes: meta.hashes,
    };
    const extension = optionalRecordingExtension(meta.extension);
    if (extension) canonical.extension = extension;
    return canonical;
}
