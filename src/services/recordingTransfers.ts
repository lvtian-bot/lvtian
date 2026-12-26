import { create } from 'zustand';

type State = { progress: number } | { failed: true; uploadScope?: string };
interface RecordingTransfers {
    items: Record<string, State>;
    revision: number;
}

export const useRecordingTransfers = create<RecordingTransfers>(() => ({ items: {}, revision: 0 }));

export function isTransferring(id: string) {
    const state = useRecordingTransfers.getState().items[id];
    return !!state && 'progress' in state;
}

export function reportProgress(id: string, sent: number, size: number) {
    const progress = size > 0 ? Math.min(100, Math.floor(100 * sent / size)) : 0;
    const { items } = useRecordingTransfers.getState();
    const previous = items[id];
    if (previous && 'progress' in previous && previous.progress === progress) return;
    useRecordingTransfers.setState({ items: { ...items, [id]: { progress } } });
}

export function finishTransfer(id: string, success: boolean, uploadScope?: string) {
    useRecordingTransfers.setState(previous => {
        const items = { ...previous.items };
        if (success) delete items[id];
        else items[id] = { failed: true, uploadScope };
        return { items, revision: success ? previous.revision + 1 : previous.revision };
    });
}

export function recordingLibraryChanged() {
    useRecordingTransfers.setState(previous => ({ revision: previous.revision + 1 }));
}
