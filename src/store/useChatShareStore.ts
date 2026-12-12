import { create } from 'zustand';

interface ChatShareState {
    pending: string;
    append: (texts: string[]) => void;
    take: () => string;
}

// Keep shared content out of navigation params, chat history and the outgoing queue.
export const useChatShareStore = create<ChatShareState>((set, get) => ({
    pending: '',
    append: texts => set(({ pending }) => ({ pending: [pending, ...texts].filter(Boolean).join('\n') })),
    take: () => {
        const { pending } = get();
        if (pending) set({ pending: '' });
        return pending;
    },
}));
